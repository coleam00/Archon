import { describe, it, expect, mock, spyOn } from 'bun:test';
import { tmpdir } from 'os';
import { join } from 'path';
import { mkdtempSync, writeFileSync } from 'fs';
import { removeTempTree } from '@archon/paths/test-utils';
import type { MergedConfig } from '@archon/core';
import {
  NO_DEFAULT_PROVIDER_MESSAGE,
  NoDefaultProviderError,
  type CredentialStatus,
} from '@archon/provider-contract';
import {
  checkAssistantLogin,
  loadAssistantLoginDeps,
  type AssistantLoginDeps,
} from './doctor-assistant-login';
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

type Stored = { vendor: string; name: string; kind: 'api_key' | 'oauth' };

/**
 * Spy core's credential store and selection: `stored` are the install's credentials, and
 * `defaults` names the one the install spends per vendor. A vendor with stored credentials
 * and no default refuses; one with none is native, as `selectCredential` decides.
 */
async function spyInstallCredentials() {
  const core = await import('@archon/core');
  let stored: Stored[] = [];
  let defaults: Record<string, string> = {};
  const list = spyOn(core, 'listCredentials').mockImplementation(async () =>
    stored.map(row => ({ ...row, id: `${row.vendor}/${row.name}`, createdAt: '', updatedAt: '' }))
  );
  const select = spyOn(core, 'selectCredential').mockImplementation(async vendor => {
    const name = defaults[vendor];
    const row = stored.find(entry => entry.vendor === vendor && entry.name === name);
    if (row) {
      return {
        state: 'named',
        vendor,
        name: row.name,
        scope: 'install',
        id: `${row.vendor}/${row.name}`,
        kind: row.kind,
      };
    }
    if (stored.some(entry => entry.vendor === vendor)) {
      return { state: 'refused', vendor, scope: 'install', message: 'none chosen', fixes: [] };
    }
    return { state: 'native', vendor };
  });
  return {
    set(next: Stored[], nextDefaults: Record<string, string> = {}) {
      stored = next;
      defaults = nextDefaults;
    },
    list,
    restore() {
      list.mockRestore();
      select.mockRestore();
    },
  };
}

describe('checkAssistantLogin', () => {
  const config: MergedConfig = {
    botName: 'test',
    assistant: 'claude',
    assistants: { claude: {}, codex: {}, pi: { model: 'anthropic/claude-sonnet-4-6' } },
    streaming: { telegram: 'batch', discord: 'batch', slack: 'batch' },
    attentionNotices: [],
    concurrency: { maxConversations: 1 },
    workflows: { autoResumeOnQuotaReset: false },
    commands: {},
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

  it('skips native login only for the vendor whose stored credential the install spends for the selected model', async () => {
    const core = await import('@archon/core');
    const { PiProvider, registerBuiltinProviders, registerCommunityProviders } = await import(
      '@archon/providers/in-process'
    );
    registerBuiltinProviders();
    registerCommunityProviders();
    const load = spyOn(core, 'loadConfig').mockResolvedValue({ ...config, assistant: 'pi' });
    const install = await spyInstallCredentials();
    const native = spyOn(PiProvider.prototype, 'checkCredential').mockResolvedValue({
      state: 'not_connected',
      source: 'native',
    });
    let selection = selected('pi', ['anthropic/claude-sonnet-4-6']);
    // No CLI identity: the install's choice, not a user's, decides.
    const check = async () => {
      const results = await checkAssistantLogin({}, selection);
      expect(results).toHaveLength(1);
      return results[0];
    };
    try {
      install.set([{ vendor: 'openai', name: 'work', kind: 'api_key' }], { openai: 'work' });
      expect(await check()).toMatchObject({ status: 'fail' });
      expect(native).toHaveBeenCalledTimes(1);
      install.set([{ vendor: 'anthropic', name: 'work', kind: 'api_key' }], { anthropic: 'work' });
      expect(await check()).toMatchObject({
        status: 'pass',
        message: "pi: uses the install's stored credential",
      });
      expect(native).toHaveBeenCalledTimes(1);
      // A stored credential the install does not spend (no default: runs refuse) stands in
      // for nothing, so the native login is checked.
      install.set([{ vendor: 'anthropic', name: 'work', kind: 'api_key' }]);
      expect(await check()).toMatchObject({ status: 'fail' });
      expect(native).toHaveBeenCalledTimes(2);
      // Pi cannot use a stored Claude subscription, so doctor checks the native login
      // and, finding none, points at the provider that can.
      install.set([{ vendor: 'anthropic', name: 'max', kind: 'oauth' }], { anthropic: 'max' });
      const subscription = await check();
      expect(subscription.status).toBe('fail');
      expect(subscription.message).toContain('`provider: claude`');
      expect(subscription).toMatchObject({
        fixes: ['Use `provider: claude`', 'give pi its own anthropic API key'],
      });
      expect(native).toHaveBeenCalledTimes(3);
      // With no model selected, doctor cannot tell which stored vendor the run uses, so a
      // missing native login is a warning that names the stored one.
      selection = selected('pi');
      install.set([{ vendor: 'anthropic', name: 'work', kind: 'api_key' }], { anthropic: 'work' });
      expect(await check()).toMatchObject({
        status: 'warn',
        message: expect.stringContaining('anthropic'),
      });
      expect(native).toHaveBeenCalledTimes(4);
      install.set([]);
      expect(await check()).toMatchObject({ status: 'fail' });
      // A failed credential lookup still runs the native check, as if nothing were stored.
      const callsBefore = native.mock.calls.length;
      install.list.mockRejectedValue(new Error('database unreachable'));
      expect(await check()).toMatchObject({
        status: 'fail',
        message:
          'pi: no native credential. Log in through pi or connect a credential with `archon ai`.',
      });
      expect(native.mock.calls.length).toBe(callsBefore + 1);
    } finally {
      native.mockRestore();
      install.restore();
      load.mockRestore();
    }
  });

  it("uses the install's stored credential without checking native login", async () => {
    const fixture = {
      ...deps({ state: 'unusable', source: 'native', evidence: 'dead native login' }),
      connectedVendors: ['anthropic'],
    };
    const [result] = await checkAssistantLogin({}, complete, async () => fixture);
    expect(result).toMatchObject({
      status: 'pass',
      message: "pi: uses the install's stored credential",
    });
    expect(fixture.provider.checkCredential).not.toHaveBeenCalled();
  });

  it('warns on a dead native login when an unconfigured model may use a stored credential', async () => {
    const fixture = {
      ...deps({ state: 'unusable', source: 'native', evidence: 'dead native login' }),
      targets: [{}],
      connectedVendors: ['anthropic', 'openai'],
    };
    const [result] = await checkAssistantLogin({}, complete, async () => fixture);
    expect(result.status).toBe('warn');
    expect(result.message).toContain('dead native login');
    expect(result.message).toContain('anthropic, openai');
    expect(result).toMatchObject({ fixes: ['set a model in assistants.pi'] });
  });

  it('fails a dead native login for a configured model with no credential vendor', async () => {
    // A Pi models.json provider: the model is set, so no stored credential can stand in.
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
        fixes: [],
      },
    ]);
  });

  it('names the install command when no provider is installed', async () => {
    const [result] = await checkAssistantLogin({}, complete, async () => {
      throw new NoDefaultProviderError({ get: () => undefined, list: () => [] });
    });
    expect(result).toMatchObject({
      status: 'warn',
      fixes: ['archon provider add <claude|codex|pi>'],
    });
  });

  it('refuses with the no-default-provider refusal when the install has no default assistant', async () => {
    const core = await import('@archon/core');
    const { registerBuiltinProviders } = await import('@archon/providers/in-process');
    registerBuiltinProviders();
    const load = spyOn(core, 'loadConfig').mockResolvedValue({ ...config, assistant: undefined });
    try {
      await expect(loadAssistantLoginDeps({}, selected('claude'))).rejects.toBeInstanceOf(
        NoDefaultProviderError
      );
      expect(await checkAssistantLogin({}, selected('claude'))).toEqual([
        {
          label: 'Assistant login',
          status: 'warn',
          message: `could not check assistant login: ${NO_DEFAULT_PROVIDER_MESSAGE}`,
          fixes: ['archon ai default <provider>', 'archon setup'],
        },
      ]);
    } finally {
      load.mockRestore();
    }
  });

  describe('with the models selection resolved for the assistant', () => {
    const piOnly: MergedConfig = {
      ...config,
      assistant: 'pi',
      assistants: { ...config.assistants, pi: {} },
    };

    async function withPi(
      selection: ProviderSelectionResult,
      stored: Stored[] = [],
      native: (model: string | undefined) => CredentialStatus = () => ({
        state: 'not_connected',
        source: 'native',
      })
    ) {
      const core = await import('@archon/core');
      const { PiProvider, registerBuiltinProviders, registerCommunityProviders } = await import(
        '@archon/providers/in-process'
      );
      registerBuiltinProviders();
      registerCommunityProviders();
      const load = spyOn(core, 'loadConfig').mockResolvedValue(piOnly);
      const install = await spyInstallCredentials();
      // Every stored credential here is its vendor's install default.
      install.set(stored, Object.fromEntries(stored.map(row => [row.vendor, row.name])));
      const check = spyOn(PiProvider.prototype, 'checkCredential').mockImplementation(
        async request => native(request.model)
      );
      try {
        const results = await checkAssistantLogin({}, selection);
        return { results, models: check.mock.calls.map(([request]) => request.model) };
      } finally {
        check.mockRestore();
        install.restore();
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
          fixes: ['Log in through pi or connect a credential with `archon ai`.'],
        },
      ]);
      const connected = await withPi(tierOnly, [
        { vendor: 'anthropic', name: 'work', kind: 'api_key' },
      ]);
      expect(connected.models).toEqual([]);
      expect(connected.results).toEqual([
        {
          label: 'Assistant login',
          status: 'pass',
          message: "pi: uses the install's stored credential",
        },
      ]);
    });

    it('checks each selected model, naming it, even two from one vendor', async () => {
      // Pi checks catalog membership before the native login, so one model's answer does not
      // stand in for another's from the same vendor.
      const { models, results } = await withPi(
        selected('pi', ['google/extension-fixture', 'google/gemini-2.5-pro', 'openai/gpt-5.5']),
        [{ vendor: 'openai', name: 'work', kind: 'api_key' }],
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
        ['pass', "pi (openai/gpt-5.5): uses the install's stored credential"],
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
