import { describe, it, expect, mock, spyOn } from 'bun:test';
import { tmpdir } from 'os';
import { join } from 'path';
import { mkdtempSync, writeFileSync } from 'fs';
import { removeTempTree } from '@archon/paths/test-utils';
import type { MergedConfig } from '@archon/core';
import type { CredentialStatus } from '@archon/provider-contract';
import { checkAssistantLogin, type AssistantLoginDeps } from './doctor-assistant-login';
import type { ProviderSelectionResult } from './doctor-workflow-providers';

/** What doctor's selection resolved: `models` for the assistant, and what it could not read. */
const selected = (
  assistant: string,
  models: string[] = [],
  unresolved: string[] = []
): ProviderSelectionResult => ({
  models: new Map(models.length > 0 ? [[assistant, new Set(models)]] : []),
  unresolved,
});
const complete = selected('pi');

describe('checkAssistantLogin', () => {
  const config: MergedConfig = {
    botName: 'test',
    assistant: 'claude',
    assistants: { claude: {}, codex: {}, pi: { model: 'anthropic/claude-sonnet-4-6' } },
    streaming: { telegram: 'batch', discord: 'batch', slack: 'batch' },
    attentionNotices: [],
    concurrency: { maxConversations: 1 },
    workflows: { autoResumeOnQuotaReset: false },
    commands: { autoLoad: false },
    defaults: { loadDefaultCommands: false, loadDefaultWorkflows: false },
  };

  const deps = (state: CredentialStatus): AssistantLoginDeps => ({
    assistant: 'pi',
    targets: [{ model: 'anthropic/claude-sonnet-4-6', vendor: 'anthropic' }],
    connectedVendors: [],
    provider: { checkCredential: mock(async () => state) },
  });

  for (const [state, expected] of [
    ['usable', 'pass'],
    ['not_checked', 'skip'],
    ['check_failed', 'warn'],
    ['unusable', 'fail'],
    ['not_connected', 'fail'],
  ] as const) {
    it(`maps ${state} to ${expected}`, async () => {
      const fixture = deps(
        state === 'unusable' || state === 'check_failed'
          ? { state, source: 'native', evidence: 'runtime evidence' }
          : { state, source: 'native' }
      );
      const [result] = await checkAssistantLogin(
        { DEFAULT_AI_ASSISTANT: 'claude', TEST_KEY: 'secret' },
        complete,
        async () => fixture
      );
      expect(result.status).toBe(expected);
      expect(result.message).toContain('pi:');
      expect(fixture.provider.checkCredential).toHaveBeenCalledWith({
        assistantConfig: fixture.assistantConfig,
        model: 'anthropic/claude-sonnet-4-6',
        env: { DEFAULT_AI_ASSISTANT: 'claude', TEST_KEY: 'secret' },
        signal: expect.any(AbortSignal),
      });
      if (state === 'check_failed' || state === 'unusable')
        expect(result.message).toContain('runtime evidence');
      if (state === 'not_checked') expect(result.message).toContain('not checked');
    });
  }

  it('checks only the configured Claude assistant', async () => {
    const { ClaudeProvider } = await import('@archon/providers/in-process');
    const check = spyOn(ClaudeProvider.prototype, 'checkCredential').mockResolvedValue({
      state: 'usable',
      source: 'native',
    });
    try {
      const result = await checkAssistantLogin(
        { DEFAULT_AI_ASSISTANT: 'pi' },
        selected('claude'),
        async () => ({
          assistant: 'claude',
          targets: [{}],
          connectedVendors: [],
          provider: new ClaudeProvider(),
        })
      );
      expect(result).toEqual([
        { label: 'Assistant login', status: 'pass', message: 'claude: usable' },
      ]);
      expect(check).toHaveBeenCalledTimes(1);
    } finally {
      check.mockRestore();
    }
  });

  it('checks the merged default assistant once, without consulting the Pi login', async () => {
    const core = await import('@archon/core');
    const { ClaudeProvider, PiProvider, registerBuiltinProviders, registerCommunityProviders } =
      await import('@archon/providers/in-process');
    registerBuiltinProviders();
    registerCommunityProviders();
    const load = spyOn(core, 'loadConfig').mockResolvedValue(config);
    const pi = spyOn(PiProvider.prototype, 'checkCredential');
    const claude = spyOn(ClaudeProvider.prototype, 'checkCredential').mockResolvedValue({
      state: 'usable',
      source: 'native',
    });
    try {
      // Several Claude tier models still make one check: Claude's credential does not
      // depend on the model, so the row is what it is without a selection.
      expect(
        await checkAssistantLogin(
          { DEFAULT_AI_ASSISTANT: 'pi' },
          selected('claude', ['haiku', 'sonnet', 'opus'])
        )
      ).toEqual([{ label: 'Assistant login', status: 'pass', message: 'claude: usable' }]);
      expect(load).toHaveBeenCalledWith(process.cwd());
      expect(pi).not.toHaveBeenCalled();
      expect(claude).toHaveBeenCalledTimes(1);
      expect(claude.mock.calls[0][0].model).toBeUndefined();
    } finally {
      load.mockRestore();
      pi.mockRestore();
      claude.mockRestore();
    }
  });

  it('checks a Pi key supplied only by merged assistant config', async () => {
    const core = await import('@archon/core');
    const { registerBuiltinProviders, registerCommunityProviders } = await import(
      '@archon/providers/in-process'
    );
    registerBuiltinProviders();
    registerCommunityProviders();
    const root = mkdtempSync(join(tmpdir(), 'doctor-pi-config-'));
    const keys = [
      'PI_CODING_AGENT_DIR',
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_OAUTH_TOKEN',
      'ANTHROPIC_AUTH_TOKEN',
    ];
    const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    for (const key of keys) delete process.env[key];
    process.env.PI_CODING_AGENT_DIR = root;
    writeFileSync(join(root, 'auth.json'), '{}');
    const load = spyOn(core, 'loadConfig').mockResolvedValue({
      ...config,
      assistant: 'pi',
      assistants: {
        ...config.assistants,
        pi: {
          model: 'anthropic/claude-sonnet-4-6',
          env: { ANTHROPIC_API_KEY: 'config-only-key' },
        },
      },
    });
    try {
      expect(
        await checkAssistantLogin({}, selected('pi', ['anthropic/claude-sonnet-4-6']))
      ).toEqual([{ label: 'Assistant login', status: 'pass', message: 'pi: usable' }]);
    } finally {
      load.mockRestore();
      for (const key of keys) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
      await removeTempTree(root);
    }
  });

  it("skips native login only for the selected model's connected vendor", async () => {
    const core = await import('@archon/core');
    const userDb = await import('@archon/core/db/users');
    const { PiProvider, registerBuiltinProviders, registerCommunityProviders } = await import(
      '@archon/providers/in-process'
    );
    registerBuiltinProviders();
    registerCommunityProviders();
    const load = spyOn(core, 'loadConfig').mockResolvedValue({ ...config, assistant: 'pi' });
    // Only the trimmed identity has a user, so a padded ARCHON_USER_ID finds the
    // connected credentials only when doctor resolves the identity like every command.
    const user = spyOn(userDb, 'findUserByPlatformIdentity').mockImplementation(async (_p, id) =>
      id === 'operator'
        ? {
            id: 'cli-user',
            display_name: null,
            email: null,
            role: 'member',
            created_at: new Date(0),
            updated_at: new Date(0),
          }
        : null
    );
    const rows = spyOn(core, 'listUserProviderKeys');
    const native = spyOn(PiProvider.prototype, 'checkCredential').mockResolvedValue({
      state: 'not_connected',
      source: 'native',
    });
    let selection = selected('pi', ['anthropic/claude-sonnet-4-6']);
    const check = async (id = 'operator') => {
      const results = await checkAssistantLogin({ ARCHON_USER_ID: id }, selection);
      expect(results).toHaveLength(1);
      return results[0];
    };
    try {
      rows.mockResolvedValue([{ provider: 'openai', kind: 'api_key', label: null }]);
      expect(await check()).toMatchObject({
        status: 'fail',
      });
      expect(native).toHaveBeenCalledTimes(1);
      rows.mockResolvedValue([{ provider: 'anthropic', kind: 'api_key', label: null }]);
      expect(await check('operator ')).toMatchObject({
        status: 'pass',
        message: 'pi: uses the credential connected in Archon',
      });
      expect(native).toHaveBeenCalledTimes(1);
      // A pre-#1955 agent-keyed row is delivered as its vendor, so it counts as one.
      rows.mockResolvedValue([{ provider: 'claude', kind: 'api_key', label: null }]);
      expect(await check()).toMatchObject({
        status: 'pass',
        message: 'pi: uses the credential connected in Archon',
      });
      expect(native).toHaveBeenCalledTimes(1);
      // Pi cannot use a connected Claude subscription, so doctor checks the native login
      // and, finding none, points at the provider that can.
      rows.mockResolvedValue([{ provider: 'anthropic', kind: 'oauth', label: null }]);
      expect(await check()).toEqual({
        label: 'Assistant login',
        status: 'fail',
        message:
          'pi: no native credential, and the anthropic subscription connected in Archon runs on `provider: claude`, not on pi. Use `provider: claude`, or give pi its own anthropic API key.',
      });
      expect(native).toHaveBeenCalledTimes(2);
      // With no model selected, doctor cannot tell which connected vendor the run uses, so a
      // missing native login is a warning that names the connected one.
      selection = selected('pi');
      rows.mockResolvedValue([{ provider: 'anthropic', kind: 'api_key', label: null }]);
      expect(await check()).toMatchObject({
        status: 'warn',
        message: expect.stringContaining('anthropic'),
      });
      expect(native).toHaveBeenCalledTimes(3);
      // A credential Pi cannot use does not soften a missing native login.
      rows.mockResolvedValue([{ provider: 'not-a-pi-vendor', kind: 'api_key', label: null }]);
      expect(await check()).toMatchObject({
        status: 'fail',
      });
      rows.mockResolvedValue([]);
      expect(await check()).toMatchObject({
        status: 'fail',
      });
      // A failed credential lookup still runs the native check, as if nothing were connected.
      const callsBefore = native.mock.calls.length;
      rows.mockRejectedValue(new Error('database unreachable'));
      expect(await check()).toMatchObject({
        status: 'fail',
        message:
          'pi: no native credential. Log in through pi or connect a credential with `archon ai`.',
      });
      expect(native.mock.calls.length).toBe(callsBefore + 1);
    } finally {
      native.mockRestore();
      rows.mockRestore();
      user.mockRestore();
      load.mockRestore();
    }
  });

  it('uses the connected credential without checking native login', async () => {
    const fixture = {
      ...deps({ state: 'unusable', source: 'native', evidence: 'dead native login' }),
      connectedVendors: ['anthropic'],
    };
    const [result] = await checkAssistantLogin({}, complete, async () => fixture);
    expect(result).toMatchObject({
      status: 'pass',
      message: 'pi: uses the credential connected in Archon',
    });
    expect(fixture.provider.checkCredential).not.toHaveBeenCalled();
  });

  it('warns on a dead native login when an unconfigured model may use a connected credential', async () => {
    const fixture = {
      ...deps({ state: 'unusable', source: 'native', evidence: 'dead native login' }),
      targets: [{}],
      connectedVendors: ['anthropic', 'openai'],
    };
    const [result] = await checkAssistantLogin({}, complete, async () => fixture);
    expect(result.status).toBe('warn');
    expect(result.message).toContain('dead native login');
    expect(result.message).toContain('anthropic, openai');
  });

  it('fails a dead native login for a configured model with no credential vendor', async () => {
    // A Pi models.json provider: the model is set, so no connected credential can stand in.
    const fixture = {
      ...deps({ state: 'unusable', source: 'native', evidence: 'dead native login' }),
      targets: [{ model: 'my-gateway/model' }],
      connectedVendors: ['anthropic'],
    };
    expect((await checkAssistantLogin({}, complete, async () => fixture))[0]).toMatchObject({
      status: 'fail',
      message: expect.not.stringContaining('set a model'),
    });
  });

  it('warns if the configured login could not be checked', async () => {
    expect(
      await checkAssistantLogin({}, complete, async () => {
        throw new Error('config unavailable');
      })
    ).toEqual([
      {
        label: 'Assistant login',
        status: 'warn',
        message: expect.stringContaining('config unavailable'),
      },
    ]);
  });

  describe('with the models selection resolved for the assistant', () => {
    const piOnly: MergedConfig = {
      ...config,
      assistant: 'pi',
      assistants: { ...config.assistants, pi: {} },
    };

    async function withPi(
      selection: ProviderSelectionResult,
      connected: { provider: string; kind: 'api_key' | 'oauth'; label: null }[] = [],
      native: (model: string | undefined) => CredentialStatus = () => ({
        state: 'not_connected',
        source: 'native',
      })
    ) {
      const core = await import('@archon/core');
      const userDb = await import('@archon/core/db/users');
      const { PiProvider, registerBuiltinProviders, registerCommunityProviders } = await import(
        '@archon/providers/in-process'
      );
      registerBuiltinProviders();
      registerCommunityProviders();
      const load = spyOn(core, 'loadConfig').mockResolvedValue(piOnly);
      const user = spyOn(userDb, 'findUserByPlatformIdentity').mockResolvedValue({
        id: 'cli-user',
        display_name: null,
        email: null,
        role: 'member',
        created_at: new Date(0),
        updated_at: new Date(0),
      });
      const rows = spyOn(core, 'listUserProviderKeys').mockResolvedValue(connected);
      const check = spyOn(PiProvider.prototype, 'checkCredential').mockImplementation(
        async request => native(request.model)
      );
      try {
        const results = await checkAssistantLogin({ ARCHON_USER_ID: 'operator' }, selection);
        return { results, models: check.mock.calls.map(([request]) => request.model) };
      } finally {
        check.mockRestore();
        rows.mockRestore();
        user.mockRestore();
        load.mockRestore();
      }
    }

    it('checks a Pi model set only on a tier, without a missing-model hint', async () => {
      const tierOnly = selected('pi', ['anthropic/claude-sonnet-4-6']);
      const native = await withPi(tierOnly);
      expect(native.models).toEqual(['anthropic/claude-sonnet-4-6']);
      expect(native.results).toEqual([
        {
          label: 'Assistant login',
          status: 'fail',
          message:
            'pi: no native credential. Log in through pi or connect a credential with `archon ai`.',
        },
      ]);
      const connected = await withPi(tierOnly, [
        { provider: 'anthropic', kind: 'api_key', label: null },
      ]);
      expect(connected.models).toEqual([]);
      expect(connected.results).toEqual([
        {
          label: 'Assistant login',
          status: 'pass',
          message: 'pi: uses the credential connected in Archon',
        },
      ]);
    });

    it('checks each selected model, naming it, even two from one vendor', async () => {
      // Pi checks catalog membership before the native login, so one model's answer does not
      // stand in for another's from the same vendor.
      const { models, results } = await withPi(
        selected('pi', ['google/extension-fixture', 'google/gemini-2.5-pro', 'openai/gpt-5.5']),
        [{ provider: 'openai', kind: 'api_key', label: null }],
        model =>
          model === 'google/extension-fixture'
            ? { state: 'not_checked', source: 'native' }
            : { state: 'not_connected', source: 'native' }
      );
      expect(models).toEqual(['google/extension-fixture', 'google/gemini-2.5-pro']);
      expect(results.map(result => [result.status, result.message])).toEqual([
        ['skip', 'pi (google/extension-fixture): not checked'],
        [
          'fail',
          'pi (google/gemini-2.5-pro): no native credential. Log in through pi or connect a credential with `archon ai`.',
        ],
        ['pass', 'pi (openai/gpt-5.5): uses the credential connected in Archon'],
      ]);
    });

    it('does not name it on an assistant whose credential does not depend on the model', async () => {
      const { registerBuiltinProviders } = await import('@archon/providers/in-process');
      registerBuiltinProviders();
      const results = await checkAssistantLogin(
        {},
        selected('claude', [], ['workflow files did not load (broken.yaml)']),
        async () => ({
          assistant: 'claude',
          targets: [{}],
          connectedVendors: [],
          provider: { checkCredential: async () => ({ state: 'usable', source: 'native' }) },
        })
      );
      expect(results).toEqual([
        { label: 'Assistant login', status: 'pass', message: 'claude: usable' },
      ]);
    });

    it('names what selection could not read when no model resolved', async () => {
      const { results } = await withPi(
        selected('pi', [], ['workflow files did not load (broken.yaml)'])
      );
      expect(results).toHaveLength(1);
      expect(results[0].message).toEndWith(
        ' (model not resolved: workflow files did not load (broken.yaml))'
      );
    });
  });
});
