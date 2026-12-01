import { describe, it, expect, beforeEach, afterEach, spyOn, mock } from 'bun:test';

// ---------------------------------------------------------------------------
// Mocks must precede the import of ./ai. The CLI handles secret input, so the
// surface is worth testing: gate, validation (before any DB / key read), the
// I1 logout-typo guard, I2 DB-error handling, and the I4 piped-stdin contract.
// Runs in its own `bun test` batch — it mock.module()s @archon/core (which other
// cli tests also mock with a different shape).
// ---------------------------------------------------------------------------

const noopLogger = () => ({
  fatal: mock(() => undefined),
  error: mock(() => undefined),
  warn: mock(() => undefined),
  info: mock(() => undefined),
  debug: mock(() => undefined),
  trace: mock(() => undefined),
  child: mock(function (this: unknown) {
    return this;
  }),
  bindings: mock(() => ({ module: 'test' })),
  isLevelEnabled: mock(() => true),
  level: 'info',
});

let enabled = true;
// Vendor-canonical ids (#1955); legacy claude/codex/copilot normalize onto them.
const KNOWN = new Set<string>(['anthropic', 'openai', 'github-copilot', 'openrouter']);
const LEGACY_ALIASES: Record<string, string> = {
  claude: 'anthropic',
  codex: 'openai',
  copilot: 'github-copilot',
};
const normalizeVendor = (id: string): string => LEGACY_ALIASES[id] ?? id;

const mockPersist = mock(
  async (_userId: string, provider: string, _apiKey: string, label?: string | null) => ({
    provider,
    kind: 'api_key' as const,
    label: label ?? null,
  })
);
const mockList = mock(
  async (_userId: string) =>
    [] as { provider: string; kind: 'api_key' | 'oauth'; label: string | null }[]
);
const mockDelete = mock(async (_userId: string, _provider: string) => {});
const mockPersistSetupToken = mock(async (_userId: string, _token: string) => ({
  provider: 'anthropic',
  kind: 'oauth' as const,
}));

const SUBSCRIPTION = new Set<string>(['anthropic', 'openai', 'github-copilot']);
const mockStartOAuth = mock(
  async (_userId: string, _provider: string) =>
    ({
      sessionId: 's1',
      mode: 'device',
      userCode: 'WXYZ',
      verificationUri: 'https://x/dev',
      expiresIn: 600,
    }) as {
      sessionId: string;
      mode: 'manual' | 'device';
      url?: string;
      userCode?: string;
      verificationUri?: string;
      expiresIn: number;
    }
);
const mockPollOAuth = mock(
  (_sessionId: string, _userId: string, _code?: string) =>
    ({ status: 'connected' }) as { status: 'pending' | 'connected' | 'error'; detail?: string }
);

const mockUpdateGlobalConfig = mock(async (_updates: unknown) => {});
let loadConfigResult: {
  assistant: string;
  tiers?: Record<string, unknown>;
  aliases?: Record<string, unknown>;
} = {
  assistant: 'claude',
  tiers: {},
};
const mockLoadConfig = mock(async () => loadConfigResult);

// Per-user prefs store (Phase 3 --scope user surface)
let userPrefsResult: Record<string, unknown> = {};
const mockGetUserAiPrefs = mock(async (_userId: string) => userPrefsResult);
const mockSetUserTiers = mock(async (_userId: string, _patch: unknown) => {});
const mockSetUserAliases = mock(async (_userId: string, _patch: unknown) => {});
const mockSetUserDefault = mock(
  async (_userId: string, _provider: string | null, _model: string | null) => {}
);

mock.module('@archon/core', () => ({
  isPerUserProviderKeysEnabled: () => enabled,
  persistProviderApiKey: mockPersist,
  listUserProviderKeys: mockList,
  deleteUserProviderKey: mockDelete,
  listConnectableVendors: () => [...KNOWN].sort(),
  isConnectableVendor: (id: string) => KNOWN.has(normalizeVendor(id)),
  normalizeCredentialVendor: normalizeVendor,
  LEGACY_VENDOR_ALIASES: LEGACY_ALIASES,
  SUBSCRIPTION_PROVIDERS: SUBSCRIPTION,
  startOAuth: mockStartOAuth,
  pollOAuth: mockPollOAuth,
  loadConfig: mockLoadConfig,
  updateGlobalConfig: mockUpdateGlobalConfig,
  getUserAiPrefs: mockGetUserAiPrefs,
  setUserTiers: mockSetUserTiers,
  setUserAliases: mockSetUserAliases,
  setUserDefault: mockSetUserDefault,
}));
mock.module('@archon/core/credentials/setup-token', () => ({
  persistAnthropicSetupToken: mockPersistSetupToken,
}));
mock.module('@archon/core/db/users', () => ({
  findOrCreateUserByPlatformIdentity: mock(async () => ({ id: 'u1' })),
}));
mock.module('./auth', () => ({ resolveCliUserId: () => 'cli-alice' }));
// The public `ai` route loads its command module directly; route setup (platform policies,
// providers, store selection) is not under test here.
const routeLoader = await import('../routes/route-loader');
mock.module('../routes/route-loader', () => ({
  ...routeLoader,
  loadRoute: async <T>(loader: () => Promise<T>) => loader(),
}));
mock.module('@archon/paths', () => ({ createLogger: noopLogger }));

// @archon/providers is NOT mocked — register the providers exercised by the
// tier/default commands so isRegisteredProvider() resolves them.
import { registerBuiltinProviders, registerOpencodeProvider } from '@archon/providers/in-process';
registerBuiltinProviders();
registerOpencodeProvider();

import {
  aiKeySetCommand,
  aiListCommand,
  aiLogoutCommand,
  aiLoginCommand,
  aiTierSetCommand,
  aiTierListCommand,
  aiTierUnsetCommand,
  aiAliasSetCommand,
  aiAliasListCommand,
  aiAliasUnsetCommand,
  aiDefaultCommand,
} from './ai';
import { parseArgs } from 'util';
import { cliArgOptions } from '../args';
import { runAi } from '../routes/commands';
import type { CliRouteContext } from '../routes/context';

let logSpy: ReturnType<typeof spyOn<Console, 'log'>>;
let errSpy: ReturnType<typeof spyOn<Console, 'error'>>;
let stdoutSpy: ReturnType<typeof spyOn>;
function out(): string {
  return [...logSpy.mock.calls, ...errSpy.mock.calls].flat().join('\n');
}

/**
 * `--json` payloads go through `writeJsonLine()` (src/utils/stdout.ts), i.e.
 * `process.stdout.write`, so a piped consumer can never get a truncated
 * document (#2384). Capture them here; real-pipe delivery is covered by
 * src/utils/stdout.test.ts.
 */
function jsonOut(): string {
  return ((stdoutSpy.mock.calls[0]?.[0] as string) ?? '').trimEnd();
}

beforeEach(() => {
  enabled = true;
  mockPersist.mockClear();
  mockList.mockClear();
  mockDelete.mockClear();
  mockUpdateGlobalConfig.mockClear();
  mockLoadConfig.mockClear();
  mockGetUserAiPrefs.mockClear();
  mockSetUserTiers.mockClear();
  mockSetUserAliases.mockClear();
  mockSetUserDefault.mockClear();
  userPrefsResult = {};
  loadConfigResult = { assistant: 'claude', tiers: {} };
  logSpy = spyOn(console, 'log').mockImplementation(() => {});
  errSpy = spyOn(console, 'error').mockImplementation(() => {});
  stdoutSpy = spyOn(process.stdout, 'write').mockImplementation((...args: unknown[]) => {
    const callback = args.find(arg => typeof arg === 'function');
    if (typeof callback === 'function') (callback as () => void)();
    return true;
  });
});
afterEach(() => {
  logSpy.mockRestore();
  errSpy.mockRestore();
  stdoutSpy.mockRestore();
});

describe('gate (vault unavailable — defensive guard)', () => {
  it('every command exits 1 with guidance and never touches the store', async () => {
    // The vault is enabled by default now (auto-key), so this branch is only
    // reachable as a defensive guard; assert it still fails closed.
    enabled = false;
    expect(await aiKeySetCommand('openrouter')).toBe(1);
    expect(await aiListCommand()).toBe(1);
    expect(await aiLogoutCommand('openrouter')).toBe(1);
    expect(out()).toContain('Credential vault unavailable');
    expect(mockPersist).not.toHaveBeenCalled();
    expect(mockList).not.toHaveBeenCalled();
    expect(mockDelete).not.toHaveBeenCalled();
  });
});

describe('aiKeySetCommand — validation before reading the key', () => {
  it('missing provider → 1, no store write', async () => {
    expect(await aiKeySetCommand(undefined)).toBe(1);
    expect(mockPersist).not.toHaveBeenCalled();
  });

  it('unknown provider → 1 with the known list, no store write', async () => {
    expect(await aiKeySetCommand('bogus')).toBe(1);
    expect(out()).toContain("Unknown provider 'bogus'");
    expect(mockPersist).not.toHaveBeenCalled();
  });
});

describe('aiKeySetCommand — piped stdin (secret input, never argv)', () => {
  let savedTTY: boolean | undefined;
  let stdinSpy: ReturnType<typeof spyOn> | undefined;

  beforeEach(() => {
    const s = process.stdin as unknown as { isTTY?: boolean };
    savedTTY = s.isTTY;
    s.isTTY = false;
  });
  afterEach(() => {
    (process.stdin as unknown as { isTTY?: boolean }).isTTY = savedTTY;
    stdinSpy?.mockRestore();
  });

  it('stores a trimmed piped key and returns 0', async () => {
    stdinSpy = spyOn(Bun.stdin, 'text').mockResolvedValue('  sk-piped-123  ');
    expect(await aiKeySetCommand('openrouter')).toBe(0);
    expect(mockPersist).toHaveBeenCalledWith('u1', 'openrouter', 'sk-piped-123');
  });

  it('empty piped stdin → 1 with a message, no store write (I4)', async () => {
    stdinSpy = spyOn(Bun.stdin, 'text').mockResolvedValue('   ');
    expect(await aiKeySetCommand('openrouter')).toBe(1);
    expect(out()).toContain('No API key provided on stdin');
    expect(mockPersist).not.toHaveBeenCalled();
  });
});

describe('aiListCommand', () => {
  it('prints a hint and returns 0 when nothing is connected', async () => {
    mockList.mockResolvedValueOnce([]);
    expect(await aiListCommand()).toBe(0);
    expect(out()).toContain('No AI provider keys connected');
  });

  it('lists connections and returns 0', async () => {
    mockList.mockResolvedValueOnce([{ provider: 'openrouter', kind: 'api_key', label: 'mine' }]);
    expect(await aiListCommand()).toBe(0);
    expect(out()).toContain('openrouter');
    expect(out()).toContain('mine');
  });

  it('DB failure → 1 (I2)', async () => {
    mockList.mockRejectedValueOnce(new Error('db down'));
    expect(await aiListCommand()).toBe(1);
    expect(out()).toContain('Failed to list provider keys');
  });
});

describe('aiLogoutCommand', () => {
  it('unknown provider → 1, no delete (I1)', async () => {
    expect(await aiLogoutCommand('bogus')).toBe(1);
    expect(out()).toContain("Unknown provider 'bogus'");
    expect(mockDelete).not.toHaveBeenCalled();
  });

  it('known provider → 0 and calls delete', async () => {
    expect(await aiLogoutCommand('openrouter')).toBe(0);
    expect(mockDelete).toHaveBeenCalledWith('u1', 'openrouter');
  });

  it('DB failure → 1 (I2)', async () => {
    mockDelete.mockRejectedValueOnce(new Error('db down'));
    expect(await aiLogoutCommand('openrouter')).toBe(1);
    expect(out()).toContain("Failed to disconnect 'openrouter'");
  });
});

describe('aiLoginCommand', () => {
  beforeEach(() => {
    mockStartOAuth.mockClear();
    mockPollOAuth.mockClear();
  });

  it('gate off → 1, no bridge call', async () => {
    enabled = false;
    expect(await aiLoginCommand('claude')).toBe(1);
    expect(mockStartOAuth).not.toHaveBeenCalled();
  });

  it('missing provider → 1', async () => {
    expect(await aiLoginCommand(undefined)).toBe(1);
    expect(mockStartOAuth).not.toHaveBeenCalled();
  });

  it('non-subscription provider → 1, no bridge call', async () => {
    expect(await aiLoginCommand('openrouter')).toBe(1);
    expect(out()).toContain('does not support subscription login');
    expect(mockStartOAuth).not.toHaveBeenCalled();
  });

  it('device flow → connected → 0', async () => {
    mockStartOAuth.mockResolvedValueOnce({
      sessionId: 's1',
      mode: 'device',
      userCode: 'WXYZ',
      verificationUri: 'https://x/dev',
      expiresIn: 600,
    });
    mockPollOAuth.mockReturnValueOnce({ status: 'connected' });
    expect(await aiLoginCommand('copilot')).toBe(0);
    // Legacy 'copilot' arg normalizes to the vendor id before the bridge (#1955).
    expect(mockStartOAuth).toHaveBeenCalledWith('u1', 'github-copilot');
    expect(out()).toContain('WXYZ');
  });

  it('device flow → error → 1', async () => {
    mockStartOAuth.mockResolvedValueOnce({
      sessionId: 's1',
      mode: 'device',
      userCode: 'WXYZ',
      verificationUri: 'https://x/dev',
      expiresIn: 600,
    });
    mockPollOAuth.mockReturnValueOnce({ status: 'error', detail: 'denied' });
    expect(await aiLoginCommand('copilot')).toBe(1);
    expect(out()).toContain('denied');
  });
});

describe('aiLoginCommand --token (setup token from stdin, never argv)', () => {
  let savedTTY: boolean | undefined;
  let stdinSpy: ReturnType<typeof spyOn> | undefined;

  beforeEach(() => {
    mockPersistSetupToken.mockClear();
    mockStartOAuth.mockClear();
    const s = process.stdin as unknown as { isTTY?: boolean };
    savedTTY = s.isTTY;
    s.isTTY = false;
  });
  afterEach(() => {
    (process.stdin as unknown as { isTTY?: boolean }).isTTY = savedTTY;
    stdinSpy?.mockRestore();
  });

  it('stores a piped token for the CLI user under anthropic, with no browser login', async () => {
    stdinSpy = spyOn(Bun.stdin, 'text').mockResolvedValue('  setup-token-1\n');
    expect(await aiLoginCommand('claude', { token: true })).toBe(0);
    expect(mockPersistSetupToken).toHaveBeenCalledWith('u1', 'setup-token-1');
    expect(mockStartOAuth).not.toHaveBeenCalled();
  });

  it('`archon ai login anthropic --token` parses and routes to the setup-token store', async () => {
    stdinSpy = spyOn(Bun.stdin, 'text').mockResolvedValue('setup-token-1');
    const { values, positionals } = parseArgs({
      args: ['ai', 'login', 'anthropic', '--token'],
      options: cliArgOptions,
      allowPositionals: true,
      strict: true,
    });
    const context = {
      values,
      positionals,
      command: positionals[0],
      subcommand: positionals[1],
      json: undefined,
    } as unknown as CliRouteContext;
    expect(await runAi(context)).toBe(0);
    expect(mockPersistSetupToken).toHaveBeenCalledWith('u1', 'setup-token-1');
    expect(mockStartOAuth).not.toHaveBeenCalled();
  });

  it('a token the import refuses → 1 with the reason and no success message', async () => {
    stdinSpy = spyOn(Bun.stdin, 'text').mockResolvedValue('revoked-token');
    mockPersistSetupToken.mockRejectedValueOnce(
      new Error('Anthropic rejected the setup token (HTTP 401). Nothing was stored.')
    );
    expect(await aiLoginCommand('anthropic', { token: true })).toBe(1);
    expect(out()).toContain('Anthropic rejected the setup token');
    expect(out()).not.toContain('✓');
  });

  it('a provider other than anthropic → 1 before reading stdin', async () => {
    stdinSpy = spyOn(Bun.stdin, 'text').mockResolvedValue('setup-token-1');
    expect(await aiLoginCommand('openai', { token: true })).toBe(1);
    expect(out()).toContain('only `anthropic` accepts one');
    expect(stdinSpy).not.toHaveBeenCalled();
    expect(mockPersistSetupToken).not.toHaveBeenCalled();
  });

  it('empty piped stdin → 1, no store write', async () => {
    stdinSpy = spyOn(Bun.stdin, 'text').mockResolvedValue('  ');
    expect(await aiLoginCommand('anthropic', { token: true })).toBe(1);
    expect(out()).toContain('No setup token provided on stdin');
    expect(mockPersistSetupToken).not.toHaveBeenCalled();
  });
});

describe('aiTierSetCommand', () => {
  it('sets a tier → 0 and writes a clean RawAliasEntry', async () => {
    expect(await aiTierSetCommand('large', 'claude', 'opus', 'high')).toBe(0);
    expect(mockUpdateGlobalConfig).toHaveBeenCalledTimes(1);
    const arg = mockUpdateGlobalConfig.mock.calls[0]?.[0] as { tiers: Record<string, unknown> };
    expect(arg.tiers.large).toEqual({ provider: 'claude', model: 'opus', effort: 'high' });
  });

  it('invalid tier name → 1, no write', async () => {
    expect(await aiTierSetCommand('huge', 'claude', 'opus', undefined)).toBe(1);
    expect(mockUpdateGlobalConfig).not.toHaveBeenCalled();
  });

  it('unknown provider → 1, no write', async () => {
    expect(await aiTierSetCommand('large', 'bogus-provider', 'x', undefined)).toBe(1);
    expect(out()).toContain('Unknown provider');
    expect(mockUpdateGlobalConfig).not.toHaveBeenCalled();
  });

  it('invalid effort for the provider → 1, no write', async () => {
    expect(await aiTierSetCommand('large', 'claude', 'opus', 'extreme')).toBe(1);
    expect(out()).toContain('Invalid effort');
    expect(mockUpdateGlobalConfig).not.toHaveBeenCalled();
  });

  it('effort for a provider without reasoning control → 1, no write', async () => {
    expect(await aiTierSetCommand('large', 'opencode', 'anthropic/claude-sonnet-4-6', 'high')).toBe(
      1
    );
    expect(out()).toContain("Provider 'opencode' does not support effort");
    expect(mockUpdateGlobalConfig).not.toHaveBeenCalled();
  });

  it('missing model → 1', async () => {
    expect(await aiTierSetCommand('large', 'claude', undefined, undefined)).toBe(1);
    expect(mockUpdateGlobalConfig).not.toHaveBeenCalled();
  });
});

describe('aiTierUnsetCommand', () => {
  it('unset → 0 and writes null', async () => {
    expect(await aiTierUnsetCommand('medium')).toBe(0);
    const arg = mockUpdateGlobalConfig.mock.calls[0]?.[0] as { tiers: Record<string, unknown> };
    expect(arg.tiers.medium).toBeNull();
    // claude ships a built-in for every tier — the message may name the fallback.
    expect(out()).toContain('built-in default');
  });

  it('no built-in for the default provider → success without claiming a fallback', async () => {
    loadConfigResult = { assistant: 'pi', tiers: {} };
    expect(await aiTierUnsetCommand('medium')).toBe(0);
    const text = out();
    expect(text).toContain("Unset tier 'medium'");
    expect(text).not.toContain('falls back to the built-in default');
    expect(text).toContain('archon ai tier set medium');
  });

  it('invalid tier → 1, no write', async () => {
    expect(await aiTierUnsetCommand('xl')).toBe(1);
    expect(mockUpdateGlobalConfig).not.toHaveBeenCalled();
  });
});

describe('aiTierListCommand', () => {
  it('lists configured tiers + built-in defaults, exits 0', async () => {
    loadConfigResult = {
      assistant: 'claude',
      tiers: { large: { provider: 'codex', model: 'gpt-5.5' } },
    };
    expect(await aiTierListCommand(false)).toBe(0);
    const text = out();
    expect(text).toContain('codex/gpt-5.5'); // configured large
    expect(text).toContain('default'); // unset tiers show their default
  });

  it('--json preserves install and user tiers and gives the user override precedence', async () => {
    loadConfigResult = {
      assistant: 'claude',
      tiers: { large: { provider: 'claude', model: 'opus' } },
    };
    userPrefsResult = { tiers: { large: { provider: 'codex', model: 'gpt-5.5' } } };

    expect(await aiTierListCommand(true)).toBe(0);

    expect(JSON.parse(jsonOut()).tiers).toContainEqual({
      tier: 'large',
      configured: { provider: 'claude', model: 'opus' },
      user: { provider: 'codex', model: 'gpt-5.5' },
      default: expect.any(Object),
      effective: { provider: 'codex', model: 'gpt-5.5' },
    });
  });

  it('--json emits structured output', async () => {
    loadConfigResult = { assistant: 'claude', tiers: {} };
    expect(await aiTierListCommand(true)).toBe(0);
    const parsed = JSON.parse(jsonOut()) as {
      defaultAssistant: string;
      tiers: unknown[];
    };
    expect(parsed.defaultAssistant).toBe('claude');
    expect(Array.isArray(parsed.tiers)).toBe(true);
  });
});

describe('aiDefaultCommand', () => {
  it('sets the default assistant → 0', async () => {
    expect(await aiDefaultCommand('codex', undefined)).toBe(0);
    expect(mockUpdateGlobalConfig).toHaveBeenCalledWith({ defaultAssistant: 'codex' });
  });

  it('with model → also writes assistants.<provider>.model', async () => {
    expect(await aiDefaultCommand('codex', 'gpt-5.5')).toBe(0);
    expect(mockUpdateGlobalConfig).toHaveBeenCalledWith({
      defaultAssistant: 'codex',
      assistants: { codex: { model: 'gpt-5.5' } },
    });
  });

  it('a deprecated provider prints its notice; a supported one does not', async () => {
    expect(await aiDefaultCommand('opencode', undefined)).toBe(0);
    expect(out()).toContain('OpenCode is deprecated');
    expect(await aiDefaultCommand('codex', undefined)).toBe(0);
    expect(out().match(/is deprecated/g)).toHaveLength(1);
  });

  it('unknown provider → 1, no write', async () => {
    expect(await aiDefaultCommand('nope', undefined)).toBe(1);
    expect(mockUpdateGlobalConfig).not.toHaveBeenCalled();
  });
});

describe('--scope user (per-user prefs, Phase 3)', () => {
  it('tier set --scope user → writes the DB store, not config.yaml', async () => {
    expect(await aiTierSetCommand('large', 'claude', 'opus', undefined, 'user')).toBe(0);
    expect(mockSetUserTiers).toHaveBeenCalledWith('u1', {
      large: { provider: 'claude', model: 'opus' },
    });
    expect(mockUpdateGlobalConfig).not.toHaveBeenCalled();
  });

  it('tier set --scope install → config.yaml, not the DB store', async () => {
    expect(await aiTierSetCommand('large', 'claude', 'opus', undefined, 'install')).toBe(0);
    expect(mockUpdateGlobalConfig).toHaveBeenCalledTimes(1);
    expect(mockSetUserTiers).not.toHaveBeenCalled();
  });

  it('invalid --scope value → 1, no writes', async () => {
    expect(await aiTierSetCommand('large', 'claude', 'opus', undefined, 'global')).toBe(1);
    expect(out()).toContain("Invalid --scope 'global'");
    expect(mockUpdateGlobalConfig).not.toHaveBeenCalled();
    expect(mockSetUserTiers).not.toHaveBeenCalled();
  });

  it('tier unset --scope user → null patch on the DB store', async () => {
    expect(await aiTierUnsetCommand('medium', 'user')).toBe(0);
    expect(mockSetUserTiers).toHaveBeenCalledWith('u1', { medium: null });
    expect(mockUpdateGlobalConfig).not.toHaveBeenCalled();
  });

  it('default --scope user → per-user default provider (model pin cleared)', async () => {
    expect(await aiDefaultCommand('codex', undefined, 'user')).toBe(0);
    expect(mockSetUserDefault).toHaveBeenCalledWith('u1', 'codex', null);
    expect(mockUpdateGlobalConfig).not.toHaveBeenCalled();
  });

  it('default <provider> <model> --scope user → atomic provider + model write', async () => {
    expect(await aiDefaultCommand('codex', 'gpt-5.5', 'user')).toBe(0);
    expect(mockSetUserDefault).toHaveBeenCalledWith('u1', 'codex', 'gpt-5.5');
    expect(mockUpdateGlobalConfig).not.toHaveBeenCalled();
  });

  it('tier list shows the per-user override with a [just you] marker', async () => {
    loadConfigResult = {
      assistant: 'claude',
      tiers: { large: { provider: 'claude', model: 'opus' } },
    };
    userPrefsResult = { tiers: { large: { provider: 'codex', model: 'gpt-5.5' } } };
    expect(await aiTierListCommand(false)).toBe(0);
    const text = out();
    expect(text).toContain('codex/gpt-5.5');
    expect(text).toContain('[just you]');
  });
});

describe('aiAliasSetCommand', () => {
  it('sets an install alias → 0 via updateGlobalConfig', async () => {
    expect(await aiAliasSetCommand('@fast', 'claude', 'haiku', undefined, undefined)).toBe(0);
    expect(mockUpdateGlobalConfig).toHaveBeenCalledWith({
      aliases: { '@fast': { provider: 'claude', model: 'haiku' } },
    });
  });

  it('--scope user → DB store', async () => {
    expect(await aiAliasSetCommand('@fast', 'claude', 'haiku', undefined, 'user')).toBe(0);
    expect(mockSetUserAliases).toHaveBeenCalledWith('u1', {
      '@fast': { provider: 'claude', model: 'haiku' },
    });
    expect(mockUpdateGlobalConfig).not.toHaveBeenCalled();
  });

  it('reserved tier name → 1, no write', async () => {
    expect(await aiAliasSetCommand('large', 'claude', 'opus', undefined, undefined)).toBe(1);
    expect(out()).toContain('reserved');
    expect(mockUpdateGlobalConfig).not.toHaveBeenCalled();
  });

  it('missing @ prefix → 1, no write', async () => {
    expect(await aiAliasSetCommand('fast', 'claude', 'haiku', undefined, undefined)).toBe(1);
    expect(out()).toContain("must start with '@'");
    expect(mockUpdateGlobalConfig).not.toHaveBeenCalled();
  });

  it('unknown provider → 1, no write', async () => {
    expect(await aiAliasSetCommand('@fast', 'bogus', 'x', undefined, undefined)).toBe(1);
    expect(mockUpdateGlobalConfig).not.toHaveBeenCalled();
  });
});

describe('aiAliasUnsetCommand', () => {
  it('install scope → null patch via updateGlobalConfig', async () => {
    expect(await aiAliasUnsetCommand('@fast', undefined)).toBe(0);
    expect(mockUpdateGlobalConfig).toHaveBeenCalledWith({ aliases: { '@fast': null } });
  });

  it('--scope user → null patch on the DB store', async () => {
    expect(await aiAliasUnsetCommand('@fast', 'user')).toBe(0);
    expect(mockSetUserAliases).toHaveBeenCalledWith('u1', { '@fast': null });
  });
});

describe('aiAliasListCommand', () => {
  it('merges install + user aliases, user wins, marker shown', async () => {
    loadConfigResult = {
      assistant: 'claude',
      aliases: {
        '@fast': { provider: 'claude', model: 'haiku' },
        '@deep': { provider: 'claude', model: 'opus' },
      },
    };
    userPrefsResult = { aliases: { '@fast': { provider: 'codex', model: 'gpt-5-mini' } } };
    expect(await aiAliasListCommand(false)).toBe(0);
    const text = out();
    expect(text).toContain('codex/gpt-5-mini');
    expect(text).toContain('[just you]');
    expect(text).toContain('claude/opus');
  });

  it('prints a hint when nothing is configured', async () => {
    expect(await aiAliasListCommand(false)).toBe(0);
    expect(out()).toContain('No @custom aliases configured');
  });

  it('--json emits structured rows', async () => {
    loadConfigResult = {
      assistant: 'claude',
      aliases: { '@fast': { provider: 'claude', model: 'haiku' } },
    };
    expect(await aiAliasListCommand(true)).toBe(0);
    const parsed = JSON.parse(jsonOut()) as { aliases: unknown[] };
    expect(Array.isArray(parsed.aliases)).toBe(true);
    expect(parsed.aliases.length).toBe(1);
  });
});
