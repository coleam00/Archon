import {
  registerBuiltinProviders,
  registerCommunityProviders,
  registerInProcessProviders,
} from './in-process';
import { describe, test, expect, beforeEach } from 'bun:test';
import {
  providerRegistry,
  getAgentProvider,
  getProviderCapabilities,
  registerProvider,
  getRegistration,
  getRegisteredProviders,
  getProviderInfoList,
  isRegisteredProvider,
  clearRegistry,
} from './registry';
import { registerPiProvider } from './community/pi/registration';
import type { ProviderRegistration, IAgentProvider } from './types';
import { EFFORT_LADDER, UnknownProviderError } from '@archon/provider-contract';

/** Minimal mock provider for testing registration. */
function makeMockProvider(id: string): IAgentProvider {
  return {
    getType: () => id,
    checkCredential: async () => ({ state: 'not_checked', source: 'native' }),
    listModels: async () => ({ state: 'unsupported' }),
    getCapabilities: () => ({
      backgroundWork: 'unobserved' as const,
      sessionResume: false,
      mcp: false,
      hooks: false,
      skills: false,
      plugins: false,
      agents: false,
      toolRestrictions: false,
      structuredOutput: false,
      requiresAllPropertiesRequired: false,
      envInjection: false,
      costControl: false,
      costReporting: false,
      effortControl: false,
      fallbackModel: false,
      sandbox: false,
      nativeTools: false,
      containerExec: false,
      settingSources: false,
    }),
    async *sendQuery() {
      yield { type: 'result' as const };
    },
  };
}

function makeMockRegistration(
  id: string,
  overrides?: Partial<ProviderRegistration>
): ProviderRegistration {
  return {
    id,
    displayName: `Mock ${id}`,
    factory: () => makeMockProvider(id),
    capabilities: makeMockProvider(id).getCapabilities(),
    builtIn: false,
    credentials: { kind: 'static', specs: [], vendorFor: () => undefined },
    ...overrides,
    parseConfig: overrides?.parseConfig ?? (raw => raw),
  };
}

describe('registry', () => {
  beforeEach(() => {
    clearRegistry();
    registerBuiltinProviders();
  });

  test('read-only registry reflects registration order without instantiating providers', () => {
    const factory = () => {
      throw new Error('metadata reads must not instantiate');
    };
    expect(providerRegistry.get('absent')).toBeUndefined();
    const entry = makeMockRegistration('custom', { factory });
    registerProvider(entry);
    expect(providerRegistry.get('custom')).toMatchObject({
      ...entry,
      factory: expect.any(Function),
    });
    expect(providerRegistry.list().map(provider => provider.id)).toEqual([
      'claude',
      'codex',
      'custom',
    ]);
    clearRegistry();
    expect(providerRegistry.list()).toEqual([]);
  });

  test('only one provider can own unprefixed model refs', () => {
    registerProvider(makeMockRegistration('first', { ownsUnprefixedModelRefs: true }));
    expect(() =>
      registerProvider(makeMockRegistration('second', { ownsUnprefixedModelRefs: true }))
    ).toThrow("Provider 'first' already owns unprefixed model refs");
    expect(providerRegistry.get('second')).toBeUndefined();
    expect(() => registerPiProvider()).toThrow(
      "Provider 'first' already owns unprefixed model refs"
    );
  });

  test('an unknown provider is refused by every lookup and is not registered', () => {
    expect(() => getAgentProvider('unknown')).toThrow(UnknownProviderError);
    expect(() => getProviderCapabilities('unknown')).toThrow(UnknownProviderError);
    expect(() => getRegistration('unknown')).toThrow(UnknownProviderError);
    expect(isRegisteredProvider('unknown')).toBe(false);
    expect(isRegisteredProvider('')).toBe(false);
    expect(isRegisteredProvider('codex')).toBe(true);
  });

  describe('getAgentProvider', () => {
    test('a removed bundled provider says it was removed and how to bring it back', () => {
      for (const id of ['copilot', 'opencode']) {
        expect(() => getAgentProvider(id)).toThrow(`Provider '${id}' was removed from Archon`);
      }
      // A plugin that registers the id takes it over.
      registerProvider(makeMockRegistration('copilot'));
      expect(getAgentProvider('copilot').getType()).toBe('copilot');
    });

    test('each call returns new instance', () => {
      const provider1 = getAgentProvider('claude');
      const provider2 = getAgentProvider('claude');

      expect(provider1).not.toBe(provider2);
    });
  });

  describe('registerProvider', () => {
    test('rejects a duplicate without replacing the existing registration', () => {
      const entry = makeMockRegistration('custom');
      registerProvider(entry);
      const registered = providerRegistry.get('custom');
      const before = providerRegistry.list();
      expect(() => registerProvider(makeMockRegistration('custom'))).toThrow(
        "Provider 'custom' is already registered"
      );
      expect(providerRegistry.get('custom')).toBe(registered);
      expect(providerRegistry.list()).toEqual(before);
    });

    test('rejects invalid fork capabilities without inserting the registration', () => {
      const entry = makeMockRegistration('invalid-fork');
      entry.capabilities.sessionFork = true;
      const before = providerRegistry.list();
      expect(() => registerProvider(entry)).toThrow(
        "Provider 'invalid-fork' cannot advertise sessionFork without sessionResume"
      );
      expect(providerRegistry.get('invalid-fork')).toBeUndefined();
      expect(providerRegistry.list()).toEqual(before);
    });

    // Instances report the descriptor's capabilities, through every way of getting one.
    test.each(['frozen', 'readonly', 'getter-only'] as const)(
      'adapts a %s provider without changing it or its method receivers',
      async shape => {
        const nativeCaps = makeMockProvider('custom').getCapabilities();
        class NativeProvider implements IAgentProvider {
          #id = 'custom';
          getType() {
            return this.#id;
          }
          getCapabilities() {
            return nativeCaps;
          }
          async *sendQuery(...args: Parameters<IAgentProvider['sendQuery']>) {
            expect(args).toEqual(['prompt', '/tmp', 'resume', { model: 'model' }]);
            yield { type: 'result' as const, sessionId: this.#id };
          }
          async checkCredential() {
            expect(this.#id).toBe('custom');
            return { state: 'not_checked' as const, source: 'native' as const };
          }
          async resolveCredentialModel() {
            return this.#id;
          }
          async diagnose() {
            return {
              checks: [{ id: this.#id, label: 'native', status: 'ok' as const, message: '' }],
            };
          }
          async listModels() {
            return { state: 'models' as const, models: [{ id: this.#id, label: this.#id }] };
          }
        }
        const native = new NativeProvider();
        if (shape === 'frozen') Object.freeze(native);
        if (shape === 'readonly') {
          Object.defineProperty(native, 'getCapabilities', {
            value: native.getCapabilities,
            writable: false,
          });
        }
        if (shape === 'getter-only') {
          Object.defineProperty(native, 'getCapabilities', {
            get: () => NativeProvider.prototype.getCapabilities,
          });
        }
        const before = Object.getOwnPropertyDescriptors(native);
        const entry = makeMockRegistration('custom', {
          factory: () => native,
          capabilities: { ...nativeCaps, backgroundWork: 'none' },
        });
        registerProvider(entry);
        const signal = new AbortController().signal;
        for (const provider of [
          getAgentProvider('custom'),
          getRegistration('custom').factory(),
          ...getRegisteredProviders()
            .filter(entry => entry.id === 'custom')
            .map(entry => entry.factory()),
        ]) {
          expect(provider.getCapabilities()).toBe(entry.capabilities);
          expect(provider.getType()).toBe('custom');
          expect(
            await Array.fromAsync(
              provider.sendQuery('prompt', '/tmp', 'resume', { model: 'model' })
            )
          ).toEqual([{ type: 'result', sessionId: 'custom' }]);
          expect(await provider.checkCredential({ env: {}, signal })).toEqual({
            state: 'not_checked',
            source: 'native',
          });
          expect(await provider.resolveCredentialModel?.({ cwd: '/tmp' })).toBe('custom');
          expect(await provider.diagnose?.({ signal })).toEqual({
            checks: [{ id: 'custom', label: 'native', status: 'ok', message: '' }],
          });
          expect(await provider.listModels({ scope: 'install', env: {}, signal })).toEqual({
            state: 'models',
            models: [{ id: 'custom', label: 'custom' }],
          });
        }
        expect(Object.getOwnPropertyDescriptors(native)).toEqual(before);
        expect(native.getCapabilities()).toBe(nativeCaps);
      }
    );

    test('shared factory results retain a separate capability view for each registration', () => {
      const native = makeMockProvider('shared');
      const nativeCaps = native.getCapabilities();
      native.getCapabilities = () => nativeCaps;
      const first = makeMockRegistration('first', {
        factory: () => native,
        capabilities: { ...nativeCaps, backgroundWork: 'none' },
      });
      const second = makeMockRegistration('second', {
        factory: () => native,
        capabilities: { ...nativeCaps, backgroundWork: 'reported' },
      });
      registerProvider(first);
      registerProvider(second);
      const firstProvider = getAgentProvider('first');
      const secondProvider = getAgentProvider('second');
      expect(firstProvider.getCapabilities()).toBe(first.capabilities);
      expect(secondProvider.getCapabilities()).toBe(second.capabilities);
      expect(firstProvider.getType()).toBe('shared');
      expect(secondProvider.getType()).toBe('shared');
      expect(native.getCapabilities()).toBe(nativeCaps);
    });
  });

  describe('getProviderInfoList', () => {
    test('returns API-safe projection without factory', () => {
      const infos = getProviderInfoList();
      expect(infos.length).toBe(2);
      for (const info of infos) {
        expect(info).toHaveProperty('id');
        expect(info).toHaveProperty('displayName');
        expect(info).toHaveProperty('capabilities');
        expect(info).toHaveProperty('builtIn');
        expect(info).not.toHaveProperty('factory');
        expect(info).not.toHaveProperty('isModelCompatible');
      }
      expect(infos.find(info => info.id === 'codex')?.effortLevels).toBe(EFFORT_LADDER);
    });
  });
});

describe('credential vendor mapping', () => {
  beforeEach(() => {
    clearRegistry();
    registerBuiltinProviders();
    registerCommunityProviders();
  });
  test('single-vendor providers resolve every model from their own spec', () => {
    for (const [id, vendor] of [
      ['claude', 'anthropic'],
      ['codex', 'openai'],
    ]) {
      const catalog = getRegistration(id).credentials;
      expect(catalog.vendorFor(undefined)).toBe(vendor);
      expect(catalog.vendorFor('any-model')).toBe(vendor);
      if (catalog.kind === 'static')
        expect(catalog.specs.map(spec => spec.vendor)).toEqual([vendor]);
    }
  });
  test('Pi maps only models whose vendor is in its catalog', () => {
    const { vendorFor } = getRegistration('pi').credentials;
    expect(vendorFor('anthropic/claude-sonnet-4-6')).toBe('anthropic');
    expect(vendorFor('github-copilot/gpt-5.6')).toBe('github-copilot');
    expect(vendorFor('google/gemini-3-pro')).toBe('google');
    expect(vendorFor('copilot/gpt-5.6')).toBe('github-copilot');
    // The ChatGPT subscription's backend names the openai credential.
    expect(vendorFor('openai-codex/gpt-5.5')).toBe('openai');
    expect(vendorFor('ollama/local')).toBeUndefined();
    expect(vendorFor('broken')).toBeUndefined();
    expect(vendorFor(undefined)).toBeUndefined();
  });
});

test('in-process registration includes the maintained providers and their factories build them', () => {
  clearRegistry();
  registerInProcessProviders();
  registerInProcessProviders();
  expect(
    getRegisteredProviders()
      .map(provider => provider.id)
      .sort()
  ).toEqual(['claude', 'codex', 'pi']);
  for (const registration of getRegisteredProviders()) {
    const provider = registration.factory();
    expect(provider.getType()).toBe(registration.id);
  }
  expect(
    getRegisteredProviders()
      .filter(provider => provider.builtIn)
      .map(provider => provider.id)
  ).toEqual(['claude', 'codex', 'pi']);
});
