// @archon-test-isolated
import { describe, test, expect, beforeAll } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { registerBuiltinProviders, registerCommunityProviders } from '@archon/providers/in-process';
import { getRegisteredProviders, getRegistration, registerProvider } from '@archon/providers';
import {
  getVendorCatalog,
  listConnectableVendors,
  isConnectableVendor,
  buildAgentCredentialMatrix,
  type AgentCredentialStatus,
} from './catalog';

import { SUBSCRIPTION_PROVIDERS, subscriptionOAuthProviderFor } from './oauth-providers';

const trackTempRoot = trackTempRoots();

beforeAll(() => {
  // The catalog derives from the provider registry — bootstrap like entrypoints do.
  registerBuiltinProviders();
  registerCommunityProviders();
});

describe('credentials/catalog', () => {
  test('every static subscription spec has a core login flow and every flow is advertised', () => {
    const vendors = new Set(
      getRegisteredProviders().flatMap(reg =>
        reg.credentials.kind === 'static'
          ? reg.credentials.specs
              .filter(spec => spec.kinds.includes('subscription'))
              .map(spec => spec.vendor)
          : []
      )
    );
    expect([...vendors].sort()).toEqual([...SUBSCRIPTION_PROVIDERS].sort());
    for (const vendor of vendors) {
      const provider = subscriptionOAuthProviderFor(vendor);
      expect(provider?.login).toBeFunction();
      expect(provider?.refreshToken).toBeFunction();
    }
  });
  test('only registered vendors have a subscription provider, never an inherited name', () => {
    for (const name of ['openrouter', 'constructor', 'toString', '__proto__']) {
      expect(subscriptionOAuthProviderFor(name), name).toBeUndefined();
    }
    expect(subscriptionOAuthProviderFor('codex')).toBe(subscriptionOAuthProviderFor('openai'));
  });

  test('union catalog merges vendors across agents with agent attribution', () => {
    const catalog = getVendorCatalog();
    // anthropic is consumed by both Claude Code and Pi.
    const anthropic = catalog.get('anthropic');
    expect(anthropic).toBeDefined();
    expect(anthropic!.agents).toContain('claude');
    expect(anthropic!.agents).toContain('pi');
    expect(anthropic!.kinds).toContain('api_key');
    expect(anthropic!.kinds).toContain('subscription');
    // The subscription comes from Claude Code: Pi consumes only an Anthropic API key.
    const pi = getRegisteredProviders().find(reg => reg.id === 'pi')!.credentials;
    expect(
      pi.kind === 'static' && pi.specs.find(spec => spec.vendor === 'anthropic')?.kinds
    ).toEqual(['api_key']);
    // Pi-only backends carry only Pi.
    expect(catalog.get('openrouter')?.agents).toEqual(['pi']);
    // Ambient-only vendors are present but not api_key-connectable.
    expect(catalog.get('amazon-bedrock')?.kinds).toEqual(['ambient']);
  });

  test('Azure uses the new Pi vendor id while existing connections remain visible', () => {
    expect(getVendorCatalog().get('azure')).toEqual({
      vendor: 'azure',
      displayName: 'Azure OpenAI',
      kinds: ['api_key'],
      agents: ['pi'],
    });
    const pi = buildAgentCredentialMatrix(
      [{ provider: 'azure-openai-responses', kind: 'api_key' }],
      {}
    ).find(agent => agent.id === 'pi');
    expect(pi?.credentials.find(credential => credential.vendor === 'azure')?.connected).toBe(
      'api_key'
    );
  });

  test('legacy agent ids are not catalog vendors', () => {
    const catalog = getVendorCatalog();
    for (const legacy of ['claude', 'codex', 'copilot']) {
      expect(catalog.has(legacy)).toBe(false);
    }
    // 'opencode' the vendor id exists via Pi's OpenCode Zen backend.
    expect(catalog.get('opencode')?.agents).toEqual(['pi']);
  });

  test('listConnectableVendors is sorted and excludes ambient-only vendors', () => {
    const vendors = listConnectableVendors();
    expect(vendors).toEqual([...vendors].sort());
    expect(vendors).toContain('anthropic');
    expect(vendors).toContain('github-copilot');
    expect(vendors).toContain('google-vertex'); // api_key-capable despite also-ambient
    expect(vendors).not.toContain('amazon-bedrock');
  });

  test('throws when a registration declares an undeliverable api_key vendor', async () => {
    const { registerProvider, clearRegistry } = await import('@archon/providers');
    try {
      registerProvider({
        id: 'broken-test-agent',
        displayName: 'Broken Test Agent',
        builtIn: false,
        parseConfig: raw => raw,
        capabilities: {} as never,
        factory: () => ({}) as never,
        credentials: {
          kind: 'static',
          vendorFor: () => 'no-such-vendor',
          specs: [{ vendor: 'no-such-vendor', displayName: 'Nope', kinds: ['api_key'] }],
        },
      });
      expect(() => getVendorCatalog()).toThrow(/no-such-vendor/);
    } finally {
      clearRegistry();
      registerBuiltinProviders();
      registerCommunityProviders();
    }
  });

  test('isConnectableVendor accepts legacy ids via normalization', () => {
    expect(isConnectableVendor('claude')).toBe(true);
    expect(isConnectableVendor('codex')).toBe(true);
    expect(isConnectableVendor('copilot')).toBe(true);
    expect(isConnectableVendor('amazon-bedrock')).toBe(false);
    expect(isConnectableVendor('bogus')).toBe(false);
  });

  describe('buildAgentCredentialMatrix', () => {
    type Matrix = ReturnType<typeof buildAgentCredentialMatrix>;

    function agent(matrix: Matrix, agentId: string): Matrix[number] {
      return matrix.find(a => a.id === agentId)!;
    }

    function readiness(matrix: Matrix, agentId: string): string | undefined {
      const entry = agent(matrix, agentId);
      return entry.catalog === 'static' ? entry.readiness : undefined;
    }

    function row(matrix: Matrix, agentId: string, vendor: string): AgentCredentialStatus {
      return agent(matrix, agentId).credentials.find(s => s.vendor === vendor)!;
    }

    test('marks user connections per vendor (legacy rows normalize)', () => {
      const matrix = buildAgentCredentialMatrix(
        [
          { provider: 'claude', kind: 'oauth' },
          { provider: 'openrouter', kind: 'api_key' },
        ],
        {}
      );
      const claude = agent(matrix, 'claude');
      expect(claude.catalog).toBe('static');
      expect(claude.credentials[0]!.vendor).toBe('anthropic');
      expect(claude.credentials[0]!.connected).toBe('oauth');
      expect(readiness(matrix, 'claude')).toBe('ready');

      expect(row(matrix, 'pi', 'openrouter').connected).toBe('api_key');
      expect(row(matrix, 'pi', 'anthropic').connected).toBe('oauth');
      expect(readiness(matrix, 'pi')).toBe('ready');
    });

    test('an agent with no credential Archon can see reads not_checked', () => {
      const matrix = buildAgentCredentialMatrix([], {});
      for (const id of ['claude', 'codex', 'pi']) {
        expect(readiness(matrix, id)).toBe('not_checked');
      }
    });

    test.each([
      [
        'the Codex setup token pair',
        { ARCHON_CODEX_ID_TOKEN: 'id', ARCHON_CODEX_ACCESS_TOKEN: 'a' },
      ],
      ['CLAUDE_USE_GLOBAL_AUTH=true', { CLAUDE_USE_GLOBAL_AUTH: 'true' }],
      ['TOKEN_ENCRYPTION_KEY', { TOKEN_ENCRYPTION_KEY: 'k' }],
    ])('%s is not a credential Claude or Codex reads: not_checked', (_name, env) => {
      const matrix = buildAgentCredentialMatrix([], env);
      expect(readiness(matrix, 'claude')).toBe('not_checked');
      expect(readiness(matrix, 'codex')).toBe('not_checked');
    });

    test('a Claude subscription makes Claude Code ready, not Pi', () => {
      const matrix = buildAgentCredentialMatrix([{ provider: 'anthropic', kind: 'oauth' }], {});
      expect(readiness(matrix, 'claude')).toBe('ready');
      expect(row(matrix, 'claude', 'anthropic')).toMatchObject({
        connectionConsumed: true,
        usable: true,
      });
      expect(row(matrix, 'pi', 'anthropic')).toMatchObject({
        connected: 'oauth',
        connectionConsumed: false,
        subscriptionAvailable: false,
        usable: false,
      });
      expect(readiness(matrix, 'pi')).toBe('not_checked');
    });

    test('install env counts only the variables the agent itself reads', () => {
      let matrix = buildAgentCredentialMatrix([], { CLAUDE_CODE_OAUTH_TOKEN: 'test-token' });
      expect(readiness(matrix, 'claude')).toBe('ready');
      expect(row(matrix, 'pi', 'anthropic').installEnv).toBe(false);
      expect(readiness(matrix, 'pi')).toBe('not_checked');
      matrix = buildAgentCredentialMatrix([], { ANTHROPIC_OAUTH_TOKEN: 'test-token' });
      expect(row(matrix, 'pi', 'anthropic').installEnv).toBe(false);
      expect(readiness(matrix, 'pi')).toBe('not_checked');
    });

    test('Codex reads CODEX_API_KEY as install env, and OPENAI_API_KEY only for Pi', () => {
      let matrix = buildAgentCredentialMatrix([], { CODEX_API_KEY: 'sk-codex' });
      expect(row(matrix, 'codex', 'openai')).toMatchObject({ installEnv: true, usable: true });
      expect(readiness(matrix, 'codex')).toBe('ready');
      expect(row(matrix, 'pi', 'openai').installEnv).toBe(false);
      matrix = buildAgentCredentialMatrix([], { OPENAI_API_KEY: 'sk-openai' });
      expect(row(matrix, 'codex', 'openai')).toMatchObject({ installEnv: false, usable: false });
      expect(row(matrix, 'pi', 'openai').installEnv).toBe(true);
    });

    test('Claude reads ANTHROPIC_AUTH_TOKEN as install env, as Claude Code does', () => {
      const matrix = buildAgentCredentialMatrix([], { ANTHROPIC_AUTH_TOKEN: 'test-token' });
      expect(row(matrix, 'claude', 'anthropic').installEnv).toBe(true);
      expect(row(matrix, 'pi', 'anthropic').installEnv).toBe(false);
    });

    test('subscriptionAvailable: all three subscription vendors connectable (#1924 gate lifted)', () => {
      const matrix = buildAgentCredentialMatrix([], {});
      const codex = agent(matrix, 'codex');
      expect(codex.credentials[0]!.vendor).toBe('openai');
      expect(codex.credentials[0]!.subscriptionAvailable).toBe(true);
      expect(agent(matrix, 'claude').credentials[0]!.subscriptionAvailable).toBe(true);
      // GitHub Copilot's subscription reaches Pi as a backend vendor.
      expect(row(matrix, 'pi', 'github-copilot').subscriptionAvailable).toBe(true);
    });

    test('install-env detection feeds readiness without any stored connection', () => {
      let matrix = buildAgentCredentialMatrix([], {});
      expect(row(matrix, 'pi', 'openrouter').installEnv).toBe(false);
      matrix = buildAgentCredentialMatrix([], { OPENROUTER_API_KEY: 'sk-or-env' });
      expect(row(matrix, 'pi', 'openrouter').installEnv).toBe(true);
      expect(readiness(matrix, 'pi')).toBe('ready');
    });

    test("a vendor's later env name counts as install env, as pi-ai reads it", () => {
      // `qwen-token-plan` accepts a per-plan name first and a shared one second; an
      // operator holding only the second is connected to Pi, so readiness must agree.
      const matrix = buildAgentCredentialMatrix([], { QWEN_TOKEN_PLAN_API_KEY: 'sk-qwen-shared' });
      expect(row(matrix, 'pi', 'qwen-token-plan')).toMatchObject({
        installEnv: true,
        usable: true,
      });
    });

    test('ambient detection reports amazon-bedrock from the AWS env chain', () => {
      let matrix = buildAgentCredentialMatrix([], {});
      expect(row(matrix, 'pi', 'amazon-bedrock').ambientConfigured).toBe(false);
      matrix = buildAgentCredentialMatrix([], { AWS_PROFILE: 'test-profile' });
      expect(row(matrix, 'pi', 'amazon-bedrock').ambientConfigured).toBe(true);
      expect(readiness(matrix, 'pi')).toBe('ready');
    });

    test('vertex ambient readiness follows the ADC file on every call, beside an API key', () => {
      // An explicit ADC path: the runtime reads the home directory once, so the default path
      // is covered by scripts/pi-ambient-conformance.test.ts in a child with a scratch home.
      const dir = trackTempRoot(mkdtempSync(join(tmpdir(), 'catalog-adc-')));
      const adc = join(dir, 'adc.json');
      writeFileSync(adc, '{}');
      const vertex = (env: Record<string, string>): AgentCredentialStatus =>
        row(buildAgentCredentialMatrix([], env), 'pi', 'google-vertex');
      const env = {
        GOOGLE_APPLICATION_CREDENTIALS: adc,
        GOOGLE_CLOUD_PROJECT: 'p',
        GOOGLE_CLOUD_LOCATION: 'l',
      };
      expect(vertex(env).ambientConfigured).toBe(true);
      // Pi uses a key before the chain; the matrix still reports both.
      expect(vertex({ ...env, GOOGLE_CLOUD_API_KEY: 'key' })).toMatchObject({
        installEnv: true,
        ambientConfigured: true,
      });
      rmSync(adc);
      expect(vertex(env).ambientConfigured).toBe(false);
    });

    test('rows report credential presence, never a value', () => {
      // Every env name a registered agent reads, plus an ambient chain, each set to a
      // value distinct enough to find anywhere in the serialized rows.
      const names = getRegisteredProviders().flatMap(reg =>
        reg.credentials.kind === 'static' ? reg.credentials.specs.flatMap(s => s.envVars ?? []) : []
      );
      const env = Object.fromEntries(
        [...names, 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_PROFILE'].map(name => [
          name,
          `synthetic-secret-${name}`,
        ])
      );
      const matrix = buildAgentCredentialMatrix([{ provider: 'anthropic', kind: 'api_key' }], env);
      for (const id of ['claude', 'codex', 'pi']) expect(readiness(matrix, id)).toBe('ready');
      expect(JSON.stringify(matrix)).not.toContain('synthetic-secret-');
    });

    test('a dynamic agent has empty credentials and no readiness', () => {
      // A provider plugin may declare a dynamic catalog: it resolves credentials itself.
      const claude = getRegistration('claude');
      registerProvider({
        ...claude,
        id: 'dynamic-agent',
        credentials: { kind: 'dynamic', vendorFor: () => undefined },
      });
      const matrix = buildAgentCredentialMatrix([{ provider: 'anthropic', kind: 'api_key' }], {});
      const dynamic = agent(matrix, 'dynamic-agent');
      expect(dynamic).toEqual({
        id: 'dynamic-agent',
        displayName: claude.displayName,
        catalog: 'dynamic',
        credentials: [],
      });
    });
  });
});
