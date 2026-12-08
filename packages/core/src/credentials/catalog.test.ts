// @archon-test-isolated
import { describe, test, expect, beforeAll, afterEach } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { registerBuiltinProviders, registerCommunityProviders } from '@archon/providers/in-process';
import {
  getRegisteredProviders,
  getRegistration,
  PI_PROVIDER_ENV_VARS,
  registerProvider,
} from '@archon/providers';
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

const TOUCHED_ENV = ['OPENROUTER_API_KEY', 'AWS_PROFILE'];
const savedEnv = new Map<string, string | undefined>(TOUCHED_ENV.map(k => [k, process.env[k]]));
afterEach(() => {
  for (const [k, v] of savedEnv) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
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
    const pi = buildAgentCredentialMatrix([
      { provider: 'azure-openai-responses', kind: 'api_key' },
    ]).find(agent => agent.id === 'pi');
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
    test('marks user connections per vendor (legacy rows normalize)', () => {
      const matrix = buildAgentCredentialMatrix([
        { provider: 'claude', kind: 'oauth' },
        { provider: 'openrouter', kind: 'api_key' },
      ]);
      const claude = matrix.find(a => a.id === 'claude')!;
      expect(claude.catalog).toBe('static');
      expect(claude.credentials[0]!.vendor).toBe('anthropic');
      expect(claude.credentials[0]!.connected).toBe('oauth');
      expect(claude.ready).toBe(true);

      const pi = matrix.find(a => a.id === 'pi')!;
      expect(pi.credentials.find(s => s.vendor === 'openrouter')!.connected).toBe('api_key');
      expect(pi.credentials.find(s => s.vendor === 'anthropic')!.connected).toBe('oauth');
      expect(pi.ready).toBe(true);
    });

    /** Runs `fn` with every credential env var the matrix reads unset, then `env` applied. */
    function withCredentialEnv(env: Record<string, string>, fn: () => void): void {
      const keys = [
        ...Object.values(PI_PROVIDER_ENV_VARS).flat(),
        'CLAUDE_API_KEY',
        'CLAUDE_CODE_OAUTH_TOKEN',
        'ANTHROPIC_OAUTH_TOKEN',
        'ANTHROPIC_AUTH_TOKEN',
        'CODEX_API_KEY',
        'AWS_PROFILE',
        'AWS_ACCESS_KEY_ID',
        'AWS_BEARER_TOKEN_BEDROCK',
        'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI',
        'AWS_CONTAINER_CREDENTIALS_FULL_URI',
        'AWS_WEB_IDENTITY_TOKEN_FILE',
        'GOOGLE_CLOUD_PROJECT',
        'GCLOUD_PROJECT',
        'GOOGLE_CLOUD_LOCATION',
        'GOOGLE_APPLICATION_CREDENTIALS',
      ];
      const saved = keys.map(key => [key, process.env[key]] as const);
      for (const key of keys) delete process.env[key];
      Object.assign(process.env, env);
      try {
        fn();
      } finally {
        for (const [key, value] of saved) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    }

    function anthropicRow(
      matrix: ReturnType<typeof buildAgentCredentialMatrix>,
      agentId: string
    ): { ready: boolean; row: AgentCredentialStatus } {
      const agent = matrix.find(a => a.id === agentId)!;
      return { ready: agent.ready, row: agent.credentials.find(s => s.vendor === 'anthropic')! };
    }

    test('a Claude subscription makes Claude Code ready, not Pi', () => {
      withCredentialEnv({}, () => {
        const matrix = buildAgentCredentialMatrix([{ provider: 'anthropic', kind: 'oauth' }]);
        const claude = anthropicRow(matrix, 'claude');
        expect(claude.ready).toBe(true);
        expect(claude.row).toMatchObject({ connectionConsumed: true, usable: true });
        const pi = anthropicRow(matrix, 'pi');
        expect(pi.row).toMatchObject({
          connected: 'oauth',
          connectionConsumed: false,
          subscriptionAvailable: false,
          usable: false,
        });
        expect(pi.ready).toBe(false);
      });
    });

    test('install env counts only the variables the agent itself reads', () => {
      withCredentialEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'test-token' }, () => {
        const matrix = buildAgentCredentialMatrix([]);
        expect(anthropicRow(matrix, 'claude').ready).toBe(true);
        expect(anthropicRow(matrix, 'pi').row.installEnv).toBe(false);
        expect(anthropicRow(matrix, 'pi').ready).toBe(false);
      });
      withCredentialEnv({ ANTHROPIC_OAUTH_TOKEN: 'test-token' }, () => {
        const pi = anthropicRow(buildAgentCredentialMatrix([]), 'pi');
        expect(pi.row.installEnv).toBe(false);
        expect(pi.ready).toBe(false);
      });
    });

    test('Codex reads CODEX_API_KEY as install env, and OPENAI_API_KEY only for Pi', () => {
      function openaiRow(agentId: string): AgentCredentialStatus {
        const agent = buildAgentCredentialMatrix([]).find(a => a.id === agentId)!;
        return agent.credentials.find(s => s.vendor === 'openai')!;
      }
      withCredentialEnv({ CODEX_API_KEY: 'sk-codex' }, () => {
        expect(openaiRow('codex')).toMatchObject({ installEnv: true, usable: true });
        expect(openaiRow('pi').installEnv).toBe(false);
      });
      withCredentialEnv({ OPENAI_API_KEY: 'sk-openai' }, () => {
        expect(openaiRow('codex')).toMatchObject({ installEnv: false, usable: false });
        expect(openaiRow('pi').installEnv).toBe(true);
      });
    });

    test('Claude reads ANTHROPIC_AUTH_TOKEN as install env, as Claude Code does', () => {
      withCredentialEnv({ ANTHROPIC_AUTH_TOKEN: 'test-token' }, () => {
        const matrix = buildAgentCredentialMatrix([]);
        expect(anthropicRow(matrix, 'claude').row.installEnv).toBe(true);
        expect(anthropicRow(matrix, 'pi').row.installEnv).toBe(false);
      });
    });

    test('subscriptionAvailable: all three subscription vendors connectable (#1924 gate lifted)', () => {
      const matrix = buildAgentCredentialMatrix([]);
      const codex = matrix.find(a => a.id === 'codex')!;
      expect(codex.credentials[0]!.vendor).toBe('openai');
      expect(codex.credentials[0]!.subscriptionAvailable).toBe(true);
      const claude = matrix.find(a => a.id === 'claude')!;
      expect(claude.credentials[0]!.subscriptionAvailable).toBe(true);
      // GitHub Copilot's subscription reaches Pi as a backend vendor.
      const copilot = matrix
        .find(a => a.id === 'pi')!
        .credentials.find(s => s.vendor === 'github-copilot')!;
      expect(copilot.subscriptionAvailable).toBe(true);
    });

    test('install-env detection feeds readiness without any stored connection', () => {
      delete process.env.OPENROUTER_API_KEY;
      let matrix = buildAgentCredentialMatrix([]);
      let pi = matrix.find(a => a.id === 'pi')!;
      const before = pi.credentials.find(s => s.vendor === 'openrouter')!;
      expect(before.installEnv).toBe(false);

      process.env.OPENROUTER_API_KEY = 'sk-or-env';
      matrix = buildAgentCredentialMatrix([]);
      pi = matrix.find(a => a.id === 'pi')!;
      const after = pi.credentials.find(s => s.vendor === 'openrouter')!;
      expect(after.installEnv).toBe(true);
      expect(pi.ready).toBe(true);
    });

    test("a vendor's later env name counts as install env, as pi-ai reads it", () => {
      // `qwen-token-plan` accepts a per-plan name first and a shared one second; an
      // operator holding only the second is connected to Pi, so readiness must agree.
      withCredentialEnv({ QWEN_TOKEN_PLAN_API_KEY: 'sk-qwen-shared' }, () => {
        const pi = buildAgentCredentialMatrix([]).find(a => a.id === 'pi')!;
        const qwen = pi.credentials.find(s => s.vendor === 'qwen-token-plan')!;
        expect(qwen.installEnv).toBe(true);
        expect(qwen.usable).toBe(true);
      });
    });

    test('ambient detection reports amazon-bedrock from the AWS env chain', () => {
      delete process.env.AWS_PROFILE;
      let matrix = buildAgentCredentialMatrix([]);
      let bedrock = matrix
        .find(a => a.id === 'pi')!
        .credentials.find(s => s.vendor === 'amazon-bedrock')!;
      expect(bedrock.ambientConfigured).toBe(false);

      process.env.AWS_PROFILE = 'test-profile';
      matrix = buildAgentCredentialMatrix([]);
      bedrock = matrix
        .find(a => a.id === 'pi')!
        .credentials.find(s => s.vendor === 'amazon-bedrock')!;
      expect(bedrock.ambientConfigured).toBe(true);
    });

    test('vertex ambient readiness follows the ADC file on every call, beside an API key', () => {
      // An explicit ADC path: the runtime reads the home directory once, so the default path
      // is covered by scripts/pi-ambient-conformance.test.ts in a child with a scratch home.
      const dir = trackTempRoot(mkdtempSync(join(tmpdir(), 'catalog-adc-')));
      const adc = join(dir, 'adc.json');
      writeFileSync(adc, '{}');
      const vertex = (): AgentCredentialStatus =>
        buildAgentCredentialMatrix([])
          .find(a => a.id === 'pi')!
          .credentials.find(s => s.vendor === 'google-vertex')!;
      const env = {
        GOOGLE_APPLICATION_CREDENTIALS: adc,
        GOOGLE_CLOUD_PROJECT: 'p',
        GOOGLE_CLOUD_LOCATION: 'l',
      };
      withCredentialEnv(env, () => {
        expect(vertex().ambientConfigured).toBe(true);
      });
      // Pi uses a key before the chain; the matrix still reports both.
      withCredentialEnv({ ...env, GOOGLE_CLOUD_API_KEY: 'key' }, () => {
        expect(vertex()).toMatchObject({ installEnv: true, ambientConfigured: true });
      });
      withCredentialEnv(env, () => {
        rmSync(adc);
        expect(vertex().ambientConfigured).toBe(false);
      });
    });

    test('a dynamic agent has empty credentials and is never ready from the matrix', () => {
      // A provider plugin may declare a dynamic catalog: it resolves credentials itself.
      const claude = getRegistration('claude');
      registerProvider({
        ...claude,
        id: 'dynamic-agent',
        credentials: { kind: 'dynamic', vendorFor: () => undefined },
      });
      const matrix = buildAgentCredentialMatrix([{ provider: 'anthropic', kind: 'api_key' }]);
      const dynamic = matrix.find(a => a.id === 'dynamic-agent')!;
      expect(dynamic.catalog).toBe('dynamic');
      expect(dynamic.credentials).toEqual([]);
      expect(dynamic.ready).toBe(false);
    });
  });
});
