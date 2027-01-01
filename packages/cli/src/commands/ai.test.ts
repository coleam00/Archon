import { describe, it, expect, beforeEach, afterEach, spyOn, mock } from 'bun:test';
import { WrongUse } from '../utils/wrong-use';

// ---------------------------------------------------------------------------
// Mocks must precede the import of ./ai. The CLI handles secret input, so the
// surface is worth testing: validation (before any DB / key read), the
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

// Vendor-canonical ids (#1955); legacy claude/codex/copilot normalize onto them.
const KNOWN = new Set<string>(['anthropic', 'openai', 'github-copilot', 'openrouter']);
const LEGACY_ALIASES: Record<string, string> = {
  claude: 'anthropic',
  codex: 'openai',
  copilot: 'github-copilot',
};
const normalizeVendor = (id: string): string => LEGACY_ALIASES[id] ?? id;

// The real name rule and refusal command, so the CLI is checked against their owners.
const { credentialNameError } = await import('@archon/core/credentials/connect-service');
const { credentialUseCommand } = await import('@archon/workflows/credential-switch');

const mockPersist = mock(async (vendor: string, name: string, _apiKey: string) => ({
  vendor,
  name,
  kind: 'api_key' as const,
}));
const mockRemove = mock(async (_vendor: string, _name: string) => true);
const mockListDefaults = mock(
  async () =>
    [] as {
      vendor: string;
      projectKey: string | null;
      name: string;
      setBy: string;
      setAt: string;
    }[]
);
const mockPersistSetupToken = mock(async (_name: string, _token: string) => {});

const SUBSCRIPTION = new Set<string>(['anthropic', 'openai', 'github-copilot']);
const mockStartOAuth = mock(
  async (_owner: string, _provider: string, _name: string) =>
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
  (_sessionId: string, _owner: string, _code?: string) =>
    ({ status: 'connected' }) as { status: 'pending' | 'connected' | 'error'; detail?: string }
);

const mockUpdateGlobalConfig = mock(async (_updates: unknown) => {});
let loadConfigResult: {
  assistant?: string;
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
type Dropped = { kind: 'entries'; names: string[] } | undefined;
const mockSetUserTiers = mock(
  async (_userId: string, _patch: unknown): Promise<Dropped> => undefined
);
const mockSetUserAliases = mock(
  async (_userId: string, _patch: unknown): Promise<Dropped> => undefined
);
const mockSetUserDefault = mock(
  async (_userId: string, _provider: string | null, _model: string | null) => {}
);

mock.module('@archon/core', () => ({
  persistProviderApiKey: mockPersist,
  removeCredential: mockRemove,
  listDefaults: mockListDefaults,
  credentialNameError,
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
const mockFindOrCreateUser = mock(async () => ({ id: 'u1' }));
const mockFindUser = mock(async (): Promise<{ id: string } | null> => ({ id: 'u1' }));
mock.module('@archon/core/db/users', () => ({
  findUserByPlatformIdentity: mockFindUser,
  findOrCreateUserByPlatformIdentity: mockFindOrCreateUser,
}));
mock.module('@archon/paths', () => ({ createLogger: noopLogger }));

// @archon/providers is NOT mocked — register the providers exercised by the
// tier/default commands so isRegisteredProvider() resolves them.
import { registerBuiltinProviders, registerProvider } from '@archon/providers/in-process';
import { getProviderCapabilities } from '@archon/providers';
registerBuiltinProviders();
// A provider with no reasoning control, as a community plugin may declare.
registerProvider({
  id: 'no-effort',
  displayName: 'no-effort',
  builtIn: false,
  capabilities: { ...getProviderCapabilities('claude'), effortControl: false },
  credentials: { kind: 'static', specs: [], vendorFor: () => undefined },
  parseConfig: raw => raw,
  factory: () => {
    throw new Error('the ai command tests never run a provider');
  },
});

import {
  aiKeySetCommand,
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
import { CliIdentityMissingError } from '../utils/cli-user';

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

const savedUserId = process.env.ARCHON_USER_ID;
beforeEach(() => {
  process.env.ARCHON_USER_ID = 'cli-alice';
  mockPersist.mockClear();
  mockRemove.mockClear();
  mockListDefaults.mockClear();
  mockPersistSetupToken.mockClear();
  mockFindOrCreateUser.mockClear();
  mockFindUser.mockReset();
  mockFindUser.mockImplementation(async () => ({ id: 'u1' }));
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
  if (savedUserId === undefined) delete process.env.ARCHON_USER_ID;
  else process.env.ARCHON_USER_ID = savedUserId;
  logSpy.mockRestore();
  errSpy.mockRestore();
  stdoutSpy.mockRestore();
});

// The credential commands belong to the install: none resolves a CLI identity, so each runs
// with ARCHON_USER_ID, USER and USERNAME unset and never looks a user up.
describe('credential commands (no CLI identity)', () => {
  const IDENTITY_KEYS = ['ARCHON_USER_ID', 'USER', 'USERNAME'] as const;
  const savedIdentity: Partial<Record<(typeof IDENTITY_KEYS)[number], string>> = {};
  let savedTTY: boolean | undefined;
  let stdinSpy: ReturnType<typeof spyOn<typeof Bun.stdin, 'text'>>;

  /** Pipe `value` on stdin (non-TTY), the way a script hands the CLI a secret. */
  function pipe(value: string): void {
    stdinSpy.mockResolvedValue(value);
  }

  beforeEach(() => {
    for (const key of IDENTITY_KEYS) {
      savedIdentity[key] = process.env[key];
      delete process.env[key];
    }
    const s = process.stdin as unknown as { isTTY?: boolean };
    savedTTY = s.isTTY;
    s.isTTY = false;
    stdinSpy = spyOn(Bun.stdin, 'text').mockResolvedValue('');
    mockStartOAuth.mockClear();
    mockPollOAuth.mockClear();
  });
  afterEach(() => {
    expect(mockFindOrCreateUser).not.toHaveBeenCalled();
    for (const key of IDENTITY_KEYS) {
      const value = savedIdentity[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    (process.stdin as unknown as { isTTY?: boolean }).isTTY = savedTTY;
    stdinSpy.mockRestore();
  });

  describe('ai key set', () => {
    it('missing vendor → a wrong use, nothing read or stored', async () => {
      await expect(aiKeySetCommand(undefined, 'work')).rejects.toBeInstanceOf(WrongUse);
      expect(stdinSpy).not.toHaveBeenCalled();
      expect(mockPersist).not.toHaveBeenCalled();
    });

    it('unknown vendor → 1 with the known list, nothing read or stored', async () => {
      expect(await aiKeySetCommand('bogus', 'work')).toBe(1);
      expect(out()).toContain("Unknown provider 'bogus'");
      expect(stdinSpy).not.toHaveBeenCalled();
      expect(mockPersist).not.toHaveBeenCalled();
    });

    it('a missing or invalid --name is refused before the key is read', async () => {
      await expect(aiKeySetCommand('openrouter', undefined)).rejects.toBeInstanceOf(WrongUse);
      expect(await aiKeySetCommand('openrouter', 'Work Key')).toBe(1);
      expect(out()).toContain("Credential name 'Work Key' is not valid");
      expect(stdinSpy).not.toHaveBeenCalled();
      expect(mockPersist).not.toHaveBeenCalled();
    });

    it('stores the trimmed piped key under the name and says how runs spend it', async () => {
      pipe('  sk-piped-123  ');
      expect(await aiKeySetCommand('openrouter', 'work')).toBe(0);
      expect(mockPersist).toHaveBeenCalledWith('openrouter', 'work', 'sk-piped-123');
      expect(out()).toContain("openrouter API key 'work'");
      expect(out()).toContain('archon credential use --vendor openrouter --name work');
      expect(out()).not.toContain('sk-piped-123');
    });

    it("a legacy agent id stores under the vendor ('claude' → 'anthropic')", async () => {
      pipe('sk-ant-api03-x');
      expect(await aiKeySetCommand('claude', 'work')).toBe(0);
      expect(mockPersist).toHaveBeenCalledWith('anthropic', 'work', 'sk-ant-api03-x');
    });

    it('empty piped stdin → 1 with a message, nothing stored (I4)', async () => {
      pipe('   ');
      expect(await aiKeySetCommand('openrouter', 'work')).toBe(1);
      expect(out()).toContain('No API key provided on stdin');
      expect(mockPersist).not.toHaveBeenCalled();
    });

    it('a store failure → 1 with its message', async () => {
      pipe('sk-x');
      mockPersist.mockRejectedValueOnce(new Error('vault locked'));
      expect(await aiKeySetCommand('openrouter', 'work')).toBe(1);
      expect(out()).toContain('vault locked');
    });
  });

  describe('ai logout', () => {
    it('unknown vendor → 1, nothing removed (I1)', async () => {
      expect(await aiLogoutCommand('bogus', 'work')).toBe(1);
      expect(out()).toContain("Unknown provider 'bogus'");
      expect(mockRemove).not.toHaveBeenCalled();
    });

    it('missing --name → a wrong use, nothing removed', async () => {
      await expect(aiLogoutCommand('openrouter', undefined)).rejects.toBeInstanceOf(WrongUse);
      expect(mockRemove).not.toHaveBeenCalled();
    });

    it('a name nothing is stored under → 1 naming it', async () => {
      mockRemove.mockResolvedValueOnce(false);
      expect(await aiLogoutCommand('openrouter', 'work')).toBe(1);
      expect(out()).toContain("No openrouter credential is stored as 'work'");
    });

    it('removes the credential and prints each default that still names it, with the command to set another', async () => {
      const at = new Date().toISOString();
      mockListDefaults.mockResolvedValueOnce([
        { vendor: 'openrouter', projectKey: null, name: 'work', setBy: 'operator', setAt: at },
        { vendor: 'openrouter', projectKey: 'proj-a', name: 'work', setBy: 'operator', setAt: at },
        { vendor: 'openrouter', projectKey: 'proj-b', name: 'home', setBy: 'operator', setAt: at },
        { vendor: 'anthropic', projectKey: 'proj-c', name: 'work', setBy: 'operator', setAt: at },
      ]);
      expect(await aiLogoutCommand('openrouter', 'work')).toBe(0);
      expect(mockRemove).toHaveBeenCalledWith('openrouter', 'work');
      const text = out();
      expect(text).toContain("Removed the openrouter credential 'work'");
      expect(text).toContain(
        `the install still names it as its default, so its openrouter runs refuse. Set another: ${credentialUseCommand('openrouter', 'install')}`
      );
      expect(text).toContain(
        `project proj-a still names it as its default, so its openrouter runs refuse. Set another: ${credentialUseCommand('openrouter', 'project')}`
      );
      expect(text).not.toContain('proj-b');
      expect(text).not.toContain('proj-c');
    });

    it('a store failure → 1 (I2)', async () => {
      mockRemove.mockRejectedValueOnce(new Error('db down'));
      expect(await aiLogoutCommand('openrouter', 'work')).toBe(1);
      expect(out()).toContain("Failed to remove 'openrouter/work'");
    });
  });

  describe('ai login', () => {
    it('missing vendor → a wrong use', async () => {
      await expect(aiLoginCommand(undefined, { name: 'work' })).rejects.toBeInstanceOf(WrongUse);
      expect(mockStartOAuth).not.toHaveBeenCalled();
    });

    it('missing --name → a wrong use, no login started', async () => {
      await expect(aiLoginCommand('copilot')).rejects.toThrow('Every stored credential has a name');
      expect(mockStartOAuth).not.toHaveBeenCalled();
    });

    it('non-subscription vendor → 1, no login started', async () => {
      expect(await aiLoginCommand('openrouter', { name: 'work' })).toBe(1);
      expect(out()).toContain('does not support subscription login');
      expect(mockStartOAuth).not.toHaveBeenCalled();
    });

    it('device flow → connected → 0, stored under the name', async () => {
      mockPollOAuth.mockReturnValueOnce({ status: 'connected' });
      expect(await aiLoginCommand('copilot', { name: 'work' })).toBe(0);
      // Legacy 'copilot' arg normalizes to the vendor id before the bridge (#1955).
      expect(mockStartOAuth).toHaveBeenCalledWith('cli', 'github-copilot', 'work');
      expect(mockPollOAuth).toHaveBeenCalledWith('s1', 'cli', undefined);
      expect(out()).toContain('WXYZ');
      expect(out()).toContain('archon credential use --vendor github-copilot --name work');
    });

    it('device flow → error → 1', async () => {
      mockPollOAuth.mockReturnValueOnce({ status: 'error', detail: 'denied' });
      expect(await aiLoginCommand('copilot', { name: 'work' })).toBe(1);
      expect(out()).toContain('denied');
    });

    it('--token imports the piped setup token under the name, with no OAuth flow', async () => {
      pipe('  sk-ant-oat01-setup  ');
      expect(await aiLoginCommand('anthropic', { name: 'work', token: true })).toBe(0);
      expect(mockPersistSetupToken).toHaveBeenCalledWith('work', 'sk-ant-oat01-setup');
      expect(mockStartOAuth).not.toHaveBeenCalled();
      expect(mockPollOAuth).not.toHaveBeenCalled();
      expect(out()).toContain("anthropic credential 'work'");
      expect(out()).not.toContain('sk-ant-oat01-setup');
    });

    it('--token with a missing or invalid --name is refused before the token is read', async () => {
      await expect(aiLoginCommand('anthropic', { token: true })).rejects.toBeInstanceOf(WrongUse);
      expect(await aiLoginCommand('anthropic', { name: '-work', token: true })).toBe(1);
      expect(out()).toContain("Credential name '-work' is not valid");
      expect(stdinSpy).not.toHaveBeenCalled();
      expect(mockPersistSetupToken).not.toHaveBeenCalled();
    });

    it('--token for another vendor → 1 before the token is read', async () => {
      expect(await aiLoginCommand('openai', { name: 'work', token: true })).toBe(1);
      expect(stdinSpy).not.toHaveBeenCalled();
      expect(mockPersistSetupToken).not.toHaveBeenCalled();
    });

    it('--token whose import is refused → 1 with the reason', async () => {
      pipe('sk-ant-oat01-setup');
      mockPersistSetupToken.mockRejectedValueOnce(new Error('Anthropic rejected the token'));
      expect(await aiLoginCommand('anthropic', { name: 'work', token: true })).toBe(1);
      expect(out()).toContain('Anthropic rejected the token');
    });
  });
});

describe('aiTierSetCommand', () => {
  it('sets a tier → 0 and writes a clean RawAliasEntry', async () => {
    expect(await aiTierSetCommand('large', 'claude', 'opus', 'high')).toBe(0);
    expect(mockUpdateGlobalConfig).toHaveBeenCalledTimes(1);
    const arg = mockUpdateGlobalConfig.mock.calls[0]?.[0] as { tiers: Record<string, unknown> };
    expect(arg.tiers.large).toEqual({ provider: 'claude', model: 'opus', effort: 'high' });
  });

  it('invalid tier name → a wrong use, no write', async () => {
    await expect(aiTierSetCommand('huge', 'claude', 'opus', undefined)).rejects.toBeInstanceOf(
      WrongUse
    );
    expect(mockUpdateGlobalConfig).not.toHaveBeenCalled();
  });

  it('unknown provider → 1, no write', async () => {
    expect(await aiTierSetCommand('large', 'bogus-provider', 'x', undefined)).toBe(1);
    expect(out()).toContain("tier 'large': Unknown provider: 'bogus-provider'");
    expect(mockUpdateGlobalConfig).not.toHaveBeenCalled();
  });

  it('invalid effort for the provider → 1, no write', async () => {
    expect(await aiTierSetCommand('large', 'claude', 'opus', 'extreme')).toBe(1);
    expect(out()).toContain(
      `tier 'large': effort: Invalid option: expected one of "minimal"|"low"|`
    );
    expect(mockUpdateGlobalConfig).not.toHaveBeenCalled();
  });

  it('empty effort → 1, no write', async () => {
    expect(await aiTierSetCommand('large', 'claude', 'opus', '')).toBe(1);
    expect(mockUpdateGlobalConfig).not.toHaveBeenCalled();
  });

  it('effort for a provider without reasoning control → 1, no write', async () => {
    expect(await aiTierSetCommand('large', 'no-effort', 'some-model', 'high')).toBe(1);
    expect(out()).toContain("Provider 'no-effort' does not support effort (tier 'large').");
    expect(mockUpdateGlobalConfig).not.toHaveBeenCalled();
  });

  it('missing model → a wrong use', async () => {
    await expect(aiTierSetCommand('large', 'claude', undefined, undefined)).rejects.toBeInstanceOf(
      WrongUse
    );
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

  it('invalid tier → a wrong use, no write', async () => {
    await expect(aiTierUnsetCommand('xl')).rejects.toBeInstanceOf(WrongUse);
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

  it('with no default assistant, says so and names the fix instead of printing undefined', async () => {
    loadConfigResult = { tiers: {} };
    expect(await aiTierListCommand(false)).toBe(0);
    expect(out()).toContain(
      'Model tiers (no default assistant; set one with: archon ai default <provider>):'
    );
    expect(out()).not.toContain('undefined');

    userPrefsResult = { defaultProvider: 'codex' };
    logSpy.mockClear();
    expect(await aiTierListCommand(false)).toBe(0);
    expect(out()).toContain('Model tiers (default assistant: none; yours: codex):');
  });

  it('--json with no default assistant gives defaultAssistant null', async () => {
    loadConfigResult = { tiers: {} };
    expect(await aiTierListCommand(true)).toBe(0);
    expect(JSON.parse(jsonOut())).toMatchObject({ defaultAssistant: null });
  });

  it('prints the install default as before', async () => {
    userPrefsResult = { defaultProvider: 'codex' };
    expect(await aiTierListCommand(false)).toBe(0);
    expect(out()).toContain('Model tiers (default assistant: claude; yours: codex):');
  });
});

// A listing reads: it finds the CLI user and never creates one.
describe('tier and alias listings read the CLI user without writing', () => {
  afterEach(() => {
    expect(mockFindOrCreateUser).not.toHaveBeenCalled();
  });

  it('an identity with no user lists the install config only, with no notice', async () => {
    mockFindUser.mockImplementation(async () => null);
    expect(await aiTierListCommand(false)).toBe(0);
    expect(await aiAliasListCommand(false)).toBe(0);
    expect(mockFindUser).toHaveBeenCalledWith('cli', 'cli-alice');
    expect(mockGetUserAiPrefs).not.toHaveBeenCalled();
    expect(out()).not.toContain('could not read');
  });

  it("a known user's stored tiers and aliases show as theirs", async () => {
    userPrefsResult = {
      tiers: { small: { provider: 'codex', model: 'gpt-5-mini' } },
      aliases: { '@fast': { provider: 'codex', model: 'gpt-5-mini' } },
    };
    expect(await aiTierListCommand(false)).toBe(0);
    expect(await aiAliasListCommand(false)).toBe(0);
    expect(mockGetUserAiPrefs).toHaveBeenCalledWith('u1');
    expect(out()).toContain('[just you]');
  });

  it('a failed lookup lists the install config with the notice', async () => {
    mockFindUser.mockImplementation(async () => {
      throw new Error('db down');
    });
    expect(await aiTierListCommand(false)).toBe(0);
    expect(out()).toContain('(could not read your per-user prefs — showing install config only)');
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

  it('a tier or alias set names the invalid stored entries it removed', async () => {
    mockSetUserTiers.mockResolvedValueOnce({ kind: 'entries', names: ['medium'] });
    expect(await aiTierSetCommand('small', 'claude', 'opus', undefined, 'user')).toBe(0);
    expect(out()).toContain('medium');
    mockSetUserAliases.mockResolvedValueOnce({ kind: 'entries', names: ['@broken'] });
    expect(await aiAliasSetCommand('@other', 'claude', 'opus', undefined, 'user')).toBe(0);
    expect(out()).toContain('@broken');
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

  it('a user-scope write with no CLI identity throws the one identity error, writing nothing', async () => {
    const keys = ['ARCHON_USER_ID', 'USER', 'USERNAME'] as const;
    const saved = keys.map(key => process.env[key]);
    for (const key of keys) delete process.env[key];
    try {
      for (const write of [
        () => aiTierSetCommand('large', 'claude', 'opus', undefined, 'user'),
        () => aiTierUnsetCommand('large', 'user'),
        () => aiAliasSetCommand('@fast', 'claude', 'haiku', undefined, 'user'),
        () => aiAliasUnsetCommand('@fast', 'user'),
        () => aiDefaultCommand('codex', undefined, 'user'),
      ]) {
        await expect(write()).rejects.toBeInstanceOf(CliIdentityMissingError);
      }
      expect(mockFindOrCreateUser).not.toHaveBeenCalled();
      expect(out()).toBe('');
    } finally {
      keys.forEach((key, i) => {
        const value = saved[i];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      });
    }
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
    expect(out()).toContain("Alias name 'fast' must be '@' followed by a name (e.g. '@fast').");
    expect(mockUpdateGlobalConfig).not.toHaveBeenCalled();
  });

  it('@ alone → 1, no write', async () => {
    expect(await aiAliasSetCommand('@', 'claude', 'haiku', undefined, undefined)).toBe(1);
    expect(out()).toContain("Alias name '@' must be '@' followed by a name (e.g. '@fast').");
    expect(mockUpdateGlobalConfig).not.toHaveBeenCalled();
  });

  it('unknown provider → 1, no write', async () => {
    expect(await aiAliasSetCommand('@fast', 'bogus', 'x', undefined, undefined)).toBe(1);
    expect(out()).toContain("alias '@fast': Unknown provider: 'bogus'");
    expect(mockUpdateGlobalConfig).not.toHaveBeenCalled();
  });

  it('invalid effort → 1, no write', async () => {
    expect(await aiAliasSetCommand('@fast', 'claude', 'haiku', 'extreme', undefined)).toBe(1);
    expect(out()).toContain(
      `alias '@fast': effort: Invalid option: expected one of "minimal"|"low"|`
    );
    expect(mockUpdateGlobalConfig).not.toHaveBeenCalled();
  });

  it('effort for a provider without reasoning control → 1, no write', async () => {
    expect(await aiAliasSetCommand('@fast', 'no-effort', 'x', 'high', undefined)).toBe(1);
    expect(out()).toContain("Provider 'no-effort' does not support effort (alias '@fast').");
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
