// @archon-test-isolated
import {
  missingProviderMessage,
  requireProvider,
  type ProviderRegistry,
  type ProviderDescriptor,
} from '@archon/provider-contract';
import { getProviderCapabilities, providerRegistry, registerProvider } from '@archon/providers';
import { describe, expect, test } from 'bun:test';
import { registerBuiltinProviders, registerCommunityProviders } from '@archon/providers/in-process';

import {
  ALIAS_NAME_RULE,
  aliasNameError,
  applyResolvedRunModelOverrides,
  buildAiProfile,
  checkPresetEntry,
  createRunModelBindingsMetadata,
  parseRunModelAssignments,
  readRunModelBindingsMetadata,
  resolveRunModelOverrides,
  isEffortValidForProvider,
  isLiteralSpec,
  resolvePresetEffort,
  resolveModelSpec,
  resolveTierWithFallback,
  selectModelRef,
  TIER_NAMES,
  validEffortsForProvider,
  type ModelAliasPreset,
  type ResolvedAiProfile,
  InstallModelError,
  resolveInstallModel,
} from './model-validation';
import builtInTierDefaults from './defaults/tier-defaults.json';
import { EFFORT_LEVELS, modelRefSchema } from './schemas';

// The effort helpers read `effortControl` off the provider registry, so the
// registry has to be populated the way a real entrypoint populates it.
registerBuiltinProviders();
registerCommunityProviders();
// A provider with no reasoning control, as a community plugin may declare.
const NO_EFFORT = 'no-effort';
registerProvider({
  id: NO_EFFORT,
  displayName: NO_EFFORT,
  builtIn: false,
  capabilities: { ...getProviderCapabilities('claude'), effortControl: false },
  credentials: { kind: 'static', specs: [], vendorFor: () => undefined },
  parseConfig: raw => raw,
  factory: () => {
    throw new Error('model validation never instantiates a provider');
  },
});

describe('buildAiProfile — tier defaults', () => {
  test('built-in tier defaults mirror tier-defaults.json, provider injected', () => {
    // Derived from the owning JSON, never restated by hand: a defaults bump
    // must not require editing this test.
    for (const [provider, tiers] of Object.entries(builtInTierDefaults)) {
      const profile = buildAiProfile(provider);
      for (const tier of TIER_NAMES) {
        // Built-in defaults are deliberately effort-free: the provider's own
        // default reasoning applies until an install configures a tier.
        expect(profile.aliases[tier]).toEqual({ provider, model: tiers[tier].model });
      }
    }
  });

  test('only claude and codex ship built-in tier defaults', () => {
    expect(Object.keys(builtInTierDefaults).sort()).toEqual(['claude', 'codex']);
    for (const provider of ['pi', NO_EFFORT]) {
      expect(Object.keys(buildAiProfile(provider).aliases)).toEqual([]);
    }
  });

  test('unknown provider yields empty alias map (no tier defaults)', () => {
    const profile = buildAiProfile('newprovider');
    expect(profile.defaultProvider).toBe('newprovider');
    expect(Object.keys(profile.aliases)).toEqual([]);
  });
});

describe('buildAiProfile — alias layering', () => {
  test('global tier override can point large to another provider', () => {
    const profile = buildAiProfile('codex', {
      globalTiers: {
        large: { provider: 'claude', model: 'opus' },
      },
    });
    expect(profile.aliases.large).toEqual({ provider: 'claude', model: 'opus' });
    expect(profile.aliases.medium?.provider).toBe('codex');
  });

  test('repo tier overrides global tier with same key', () => {
    const profile = buildAiProfile('claude', {
      globalTiers: {
        medium: { provider: 'claude', model: 'sonnet' },
        small: { provider: 'claude', model: 'haiku' },
      },
      repoTiers: {
        medium: { provider: 'codex', model: 'gpt-5.5', effort: 'medium' },
      },
    });
    expect(profile.aliases.medium).toEqual({
      provider: 'codex',
      model: 'gpt-5.5',
      effort: 'medium',
    });
    expect(profile.aliases.small).toEqual({ provider: 'claude', model: 'haiku' });
  });

  test('partial tier configs still use fallback order', () => {
    const profile = buildAiProfile('newprovider', {
      repoTiers: {
        small: { provider: 'pi', model: 'minimax-m3' },
      },
    });
    expect(resolveModelSpec(profile, 'large')).toEqual({
      provider: 'pi',
      model: 'minimax-m3',
    });
  });

  test('tier entry effort is preserved', () => {
    const profile = buildAiProfile('claude', {
      repoTiers: {
        large: {
          provider: 'claude',
          model: 'opus',
          effort: 'max',
        },
      },
    });
    expect(profile.aliases.large).toEqual({
      provider: 'claude',
      model: 'opus',
      effort: 'max',
    });
  });

  test('rejects unknown tier override key', () => {
    expect(() =>
      buildAiProfile('claude', {
        repoTiers: {
          // Intentional invalid config shape to exercise runtime validation.
          tiny: { provider: 'claude', model: 'haiku' },
        } as never,
      })
    ).toThrow(/Tier name 'tiny' is invalid/);
  });

  test('repo alias overrides global alias with same name', () => {
    const profile = buildAiProfile('claude', {
      globalAliases: {
        '@cheap': { provider: 'claude', model: 'haiku' },
      },
      repoAliases: {
        '@cheap': { provider: 'codex', model: 'gpt-5-mini' },
      },
    });
    expect(profile.aliases['@cheap']).toEqual({
      provider: 'codex',
      model: 'gpt-5-mini',
    });
  });

  test('global alias not overridden by repo survives', () => {
    const profile = buildAiProfile('claude', {
      globalAliases: {
        '@reasoning': { provider: 'claude', model: 'opus' },
      },
      repoAliases: {
        '@cheap': { provider: 'claude', model: 'haiku' },
      },
    });
    expect(profile.aliases['@reasoning']).toEqual({
      provider: 'claude',
      model: 'opus',
    });
    expect(profile.aliases['@cheap']).toEqual({
      provider: 'claude',
      model: 'haiku',
    });
  });

  test('custom @ prefix aliases are included in the map', () => {
    const profile = buildAiProfile('claude', {
      globalAliases: {
        '@fast': { provider: 'claude', model: 'haiku' },
      },
    });
    expect(profile.aliases['@fast']).toBeDefined();
  });

  test('alias entry effort is preserved', () => {
    const profile = buildAiProfile('codex', {
      repoAliases: {
        '@deep': { provider: 'codex', model: 'gpt-5.6-sol', effort: 'xhigh' },
      },
    });
    expect(profile.aliases['@deep']?.effort).toBe('xhigh');
  });

  test('rejects retired thinking config and names effort', () => {
    expect(() =>
      buildAiProfile('claude', {
        repoAliases: {
          '@think': { provider: 'claude', model: 'opus', thinking: 'enabled' },
        } as never,
      })
    ).toThrow(/thinking:.*effort:/);
  });
});

describe('buildAiProfile — per-user layer (highest precedence)', () => {
  test('user tier overrides repo tier with same key', () => {
    const profile = buildAiProfile('claude', {
      repoTiers: {
        large: { provider: 'claude', model: 'opus' },
      },
      userTiers: {
        large: { provider: 'codex', model: 'gpt-5.5', effort: 'high' },
      },
    });
    expect(profile.aliases.large).toEqual({
      provider: 'codex',
      model: 'gpt-5.5',
      effort: 'high',
    });
  });

  test('user alias overrides repo alias with same name', () => {
    const profile = buildAiProfile('claude', {
      repoAliases: {
        '@cheap': { provider: 'claude', model: 'haiku' },
      },
      userAliases: {
        '@cheap': { provider: 'pi', model: 'openrouter/qwen/qwen3-coder' },
      },
    });
    expect(profile.aliases['@cheap']).toEqual({
      provider: 'pi',
      model: 'openrouter/qwen/qwen3-coder',
    });
  });

  test('repo tier not overridden by user survives alongside user tier', () => {
    const profile = buildAiProfile('claude', {
      repoTiers: {
        small: { provider: 'claude', model: 'haiku' },
      },
      userTiers: {
        large: { provider: 'claude', model: 'opus' },
      },
    });
    expect(profile.aliases.small).toEqual({ provider: 'claude', model: 'haiku' });
    expect(profile.aliases.large).toEqual({ provider: 'claude', model: 'opus' });
  });

  test('per-user default provider rebases tier defaults', () => {
    // The caller passes the user's defaultProvider as the first arg — the
    // built-in tier defaults must follow it, not the install config's provider.
    const profile = buildAiProfile('codex', {});
    expect(profile.defaultProvider).toBe('codex');
    expect(profile.aliases.medium?.provider).toBe('codex');
  });

  test('absent user layer behaves exactly as before', () => {
    const withEmpty = buildAiProfile('claude', {
      repoTiers: { medium: { provider: 'claude', model: 'sonnet' } },
      userTiers: undefined,
      userAliases: undefined,
    });
    const without = buildAiProfile('claude', {
      repoTiers: { medium: { provider: 'claude', model: 'sonnet' } },
    });
    expect(withEmpty).toEqual(without);
  });

  test('user tiers validate tier names like other layers', () => {
    expect(() =>
      buildAiProfile('claude', {
        userTiers: { tiny: { provider: 'claude', model: 'haiku' } } as never,
      })
    ).toThrow(/Tier name 'tiny' is invalid/);
  });

  test('resolveTierWithFallback reports the matched tier (exact match)', () => {
    const profile = buildAiProfile('claude', {});
    const { matchedTier, preset } = resolveTierWithFallback(profile, 'large');
    expect(matchedTier).toBe('large');
    expect(preset.provider).toBe('claude');
  });

  test('resolveTierWithFallback reports the matched tier (fallback)', () => {
    // 'newprovider' has no built-in defaults, so only the configured tier exists.
    const profile = buildAiProfile('newprovider', {
      userTiers: { small: { provider: 'pi', model: 'minimax-m3' } },
    });
    const { matchedTier, preset } = resolveTierWithFallback(profile, 'large');
    expect(matchedTier).toBe('small');
    expect(preset).toEqual({ provider: 'pi', model: 'minimax-m3' });
  });

  test('resolveTierWithFallback throws when no tier preset exists at all', () => {
    const profile = buildAiProfile('newprovider', {});
    expect(() => resolveTierWithFallback(profile, 'large')).toThrow(/no configured preset/);
  });

  test('user aliases validate @ prefix and reserved names', () => {
    expect(() =>
      buildAiProfile('claude', {
        userAliases: { large: { provider: 'claude', model: 'opus' } },
      })
    ).toThrow(/reserved/);
    expect(() =>
      buildAiProfile('claude', {
        userAliases: { fast: { provider: 'claude', model: 'haiku' } },
      })
    ).toThrow("Alias name 'fast' must be '@' followed by a name (e.g. '@fast').");
  });

  test('a config.yaml alias named @ alone fails the profile build', () => {
    expect(() =>
      buildAiProfile('claude', {
        globalAliases: { '@': { provider: 'claude', model: 'haiku' } },
      })
    ).toThrow("Alias name '@' must be '@' followed by a name (e.g. '@fast').");
  });
});

describe('aliasNameError', () => {
  test('refuses a tier name, a name without @, and @ alone; accepts @name', () => {
    expect(aliasNameError('small')).toBe(
      "Alias name 'small' is reserved (small/medium/large are tier keywords). Use a different name."
    );
    expect(aliasNameError('planner')).toBe(
      "Alias name 'planner' must be '@' followed by a name (e.g. '@planner')."
    );
    expect(aliasNameError('@')).toBe(
      "Alias name '@' must be '@' followed by a name (e.g. '@fast')."
    );
    expect(aliasNameError('@planner')).toBeNull();
    // The nameless form a stored-prefs refusal states.
    expect(ALIAS_NAME_RULE).toBe(
      "An alias name is '@' followed by a name, not a tier name (small/medium/large are tier keywords)"
    );
  });
});

describe('per-run model bindings', () => {
  const base = buildAiProfile('claude', {
    repoAliases: {
      '@planner': { provider: 'claude', model: 'opus', effort: 'high' },
      '@cheap': { provider: 'claude', model: 'haiku' },
    },
  });

  test('parses repeatable tier and alias assignments', () => {
    expect(
      parseRunModelAssignments(['large=openai/gpt-5.6', '@planner=codex/gpt-5.6-sol'])
    ).toEqual({
      tiers: { large: 'openai/gpt-5.6' },
      aliases: { '@planner': 'codex/gpt-5.6-sol' },
    });
  });

  test('rejects bare, malformed, and duplicate assignments', () => {
    expect(() => parseRunModelAssignments(['openai/gpt-5.6'])).toThrow(/Expected/);
    expect(() => parseRunModelAssignments(['large='])).toThrow(/Expected/);
    expect(() => parseRunModelAssignments(['large=   '])).toThrow(/Expected/);
    expect(() => parseRunModelAssignments(['tiny=x'])).toThrow(aliasNameError('tiny') ?? '');
    expect(() => parseRunModelAssignments(['@=x'])).toThrow(aliasNameError('@') ?? '');
    expect(() => parseRunModelAssignments(['large=x', 'large=y'])).toThrow(/Duplicate/);
  });

  test('refuses an explicit run override for an alias named @ alone', () => {
    expect(() =>
      resolveRunModelOverrides(providerRegistry, base, { aliases: { '@': 'claude/haiku' } })
    ).toThrow();
  });

  test('resolves vendor/model as Pi and changes only the named tier', () => {
    const run = resolveRunModelOverrides(providerRegistry, base, {
      tiers: { large: 'openai/gpt-5.6' },
    });
    const effective = buildAiProfile('claude', {
      repoAliases: {
        '@planner': { provider: 'claude', model: 'opus', effort: 'high' },
        '@cheap': { provider: 'claude', model: 'haiku' },
      },
      runTiers: run.tiers,
      runAliases: run.aliases,
    });

    expect(effective.aliases.large).toEqual({ provider: 'pi', model: 'openai/gpt-5.6' });
    expect(effective.aliases.small).toEqual(base.aliases.small);
    expect(effective.aliases.medium).toEqual(base.aliases.medium);
    expect(effective.aliases['@planner']).toEqual(base.aliases['@planner']);
    expect(resolveModelSpec(effective, 'medium')).toEqual(base.aliases.medium);
    expect(resolveModelSpec(effective, 'claude-opus-pinned')).toEqual({
      literal: 'claude-opus-pinned',
    });
  });

  test('registered agent refs switch provider and Pi refs require their vendor prefix', () => {
    expect(
      resolveRunModelOverrides(providerRegistry, base, { tiers: { large: 'codex/gpt-5.6-sol' } })
        .tiers?.large
    ).toEqual({ provider: 'codex', model: 'gpt-5.6-sol' });
    expect(
      resolveRunModelOverrides(providerRegistry, base, {
        tiers: { large: 'pi/openrouter/qwen/qwen3' },
      }).tiers?.large
    ).toEqual({ provider: 'pi', model: 'openrouter/qwen/qwen3' });
    expect(() =>
      resolveRunModelOverrides(providerRegistry, base, { tiers: { large: 'pi/not-a-model' } })
    ).toThrow("Model override 'large' has invalid pi model 'not-a-model': ");
  });

  test('unprefixed refs follow the supplied owner and its parser', () => {
    const owner: ProviderDescriptor = {
      ...requireProvider(providerRegistry, 'pi'),
      id: 'custom',
      parseConfig: raw => ({ ...raw, model: String(raw.model).toLowerCase() }),
    };
    const providers: ProviderRegistry = {
      get: id => (id === owner.id ? owner : undefined),
      list: () => [owner],
    };
    expect(resolveRunModelOverrides(providers, base, { tiers: { large: 'vendor/MODEL' } })).toEqual(
      { tiers: { large: { provider: 'custom', model: 'vendor/model' } } }
    );
  });

  test('unprefixed refs reject multiple owners regardless of registration order', () => {
    const first: ProviderDescriptor = { ...requireProvider(providerRegistry, 'pi'), id: 'first' };
    const second: ProviderDescriptor = { ...first, id: 'second' };
    for (const owners of [
      [first, second],
      [second, first],
    ]) {
      const providers: ProviderRegistry = {
        get: id => owners.find(provider => provider.id === id),
        list: () => owners,
      };
      expect(() =>
        resolveRunModelOverrides(providers, base, { tiers: { large: 'vendor/model' } })
      ).toThrow("Model override 'large' has ambiguous unprefixed model ownership: first, second.");
    }
  });

  test('unprefixed refs without an owner fail with the provider-neutral message', () => {
    const providers: ProviderRegistry = {
      get: id => providerRegistry.get(id),
      list: () => providerRegistry.list().filter(provider => !provider.ownsUnprefixedModelRefs),
    };
    expect(() =>
      resolveRunModelOverrides(providers, base, { tiers: { large: 'vendor/model' } })
    ).toThrow(
      "Model override 'large' has invalid model 'vendor/model'. Expected <agent>/<model> or <vendor>/<model>."
    );
  });

  test('an unprefixed owner rejecting a ref produces the provider-neutral message', () => {
    const owner: ProviderDescriptor = {
      ...requireProvider(providerRegistry, 'pi'),
      id: 'custom',
      parseConfig: () => {
        throw new Error('unsupported vendor');
      },
    };
    const providers: ProviderRegistry = { get: () => undefined, list: () => [owner] };
    expect(() =>
      resolveRunModelOverrides(providers, base, { tiers: { large: 'vendor/model' } })
    ).toThrow(
      "Model override 'large' has invalid model 'vendor/model'. Expected <agent>/<model> or <vendor>/<model>."
    );
  });

  test('provider model parsers canonicalize the final explicit override', () => {
    expect(
      resolveRunModelOverrides(providerRegistry, base, {
        tiers: { large: 'pi/ openai / gpt-5.6 ' },
      }).tiers?.large
    ).toEqual({ provider: 'pi', model: 'openai/gpt-5.6' });
  });

  test('applies resolved overrides as a sparse overlay', () => {
    const overrides = resolveRunModelOverrides(providerRegistry, base, {
      tiers: { large: 'openai/gpt-5.6' },
    });
    const effective = applyResolvedRunModelOverrides(base, overrides);

    expect(effective.defaultProvider).toBe(base.defaultProvider);
    expect(effective.aliases.small).toEqual(base.aliases.small);
    expect(effective.aliases['@planner']).toEqual(base.aliases['@planner']);
    expect(effective.aliases.large).toEqual({ provider: 'pi', model: 'openai/gpt-5.6' });
  });

  test('unqualified literals inherit the target provider and preset refs copy options', () => {
    expect(
      resolveRunModelOverrides(providerRegistry, base, { tiers: { large: 'opus-next' } }).tiers
        ?.large
    ).toEqual({
      provider: 'claude',
      model: 'opus-next',
    });
    expect(
      resolveRunModelOverrides(providerRegistry, base, { aliases: { '@cheap': '@planner' } })
        .aliases?.['@cheap']
    ).toEqual({ provider: 'claude', model: 'opus', effort: 'high' });
  });

  test('copied lower aliases cannot carry unsupported run controls into the final binding', () => {
    const unsupportedEffort = buildAiProfile(NO_EFFORT, {
      repoAliases: {
        '@source': { provider: NO_EFFORT, model: 'gpt-5.6', effort: 'high' },
        '@target': { provider: NO_EFFORT, model: 'gpt-5' },
      },
    });
    expect(() =>
      resolveRunModelOverrides(providerRegistry, unsupportedEffort, {
        aliases: { '@target': '@source' },
      })
    ).toThrow(/cannot apply effort/);
  });

  test('binds an alias nobody configured when the spec names its provider', () => {
    expect(
      resolveRunModelOverrides(providerRegistry, base, {
        aliases: { '@implementer': 'codex/gpt-5.5' },
      }).aliases?.['@implementer']
    ).toEqual({ provider: 'codex', model: 'gpt-5.5' });
  });

  test('rejects unknown alias targets and references', () => {
    expect(() =>
      resolveRunModelOverrides(providerRegistry, base, { aliases: { '@missing': 'opus' } })
    ).toThrow(/'@missing' is not configured/);
    expect(() =>
      resolveRunModelOverrides(providerRegistry, base, { tiers: { large: '@missing' } })
    ).toThrow(/Unknown alias '@missing'/);
  });

  test('metadata round-trips the sparse override and effective snapshot', () => {
    const overrides = resolveRunModelOverrides(providerRegistry, base, {
      tiers: { large: 'openai/gpt-5.6' },
    });
    const effective = buildAiProfile('claude', {
      repoAliases: {
        '@planner': { provider: 'claude', model: 'opus', effort: 'high' },
        '@cheap': { provider: 'claude', model: 'haiku' },
      },
      runTiers: overrides.tiers,
    });
    const value = createRunModelBindingsMetadata(overrides, effective);

    expect(readRunModelBindingsMetadata(providerRegistry, { model_bindings: value })).toEqual(
      value
    );
    expect(() => readRunModelBindingsMetadata(providerRegistry, { model_bindings: 'bad' })).toThrow(
      /invalid/
    );
    expect(() =>
      readRunModelBindingsMetadata(providerRegistry, {
        model_bindings: { ...value, overrides: { tiers: 1 } },
      })
    ).toThrow(/invalid model_bindings tiers/);
    expect(() =>
      readRunModelBindingsMetadata(providerRegistry, {
        model_bindings: { ...value, overrides: { aliases: [] } },
      })
    ).toThrow(/invalid model_bindings aliases/);
    expect(() =>
      readRunModelBindingsMetadata(providerRegistry, {
        model_bindings: {
          ...value,
          overrides: {
            aliases: { planner: { provider: 'claude', model: 'opus' } },
          },
        },
      })
    ).toThrow(/invalid model_bindings aliases/);
    expect(() =>
      readRunModelBindingsMetadata(providerRegistry, {
        model_bindings: {
          ...value,
          overrides: {
            tiers: {
              large: {
                provider: 'claude',
                model: 'opus',
                thinking: { type: 'enabled', budgetTokens: -1 },
              },
            },
          },
        },
      })
    ).toThrow(/thinking:.*effort:/);
    expect(() =>
      readRunModelBindingsMetadata(providerRegistry, {
        model_bindings: {
          ...value,
          effective: {
            ...value.effective,
            aliases: {
              ...value.effective.aliases,
              large: { provider: 'codex', model: 'gpt-5.6-sol', effort: 'warp' },
            },
          },
        },
      })
    ).toThrow(/invalid effort/);
    expect(
      readRunModelBindingsMetadata(providerRegistry, {
        model_bindings: {
          ...value,
          effective: {
            ...value.effective,
            aliases: {
              ...value.effective.aliases,
              medium: {
                provider: NO_EFFORT,
                model: 'claude-sonnet-4-6',
                effort: 'ultra',
              },
            },
          },
        },
      })
    ).toBeDefined();
    expect(() =>
      readRunModelBindingsMetadata(providerRegistry, {
        model_bindings: {
          ...value,
          overrides: {
            tiers: { large: { provider: 'removed-provider', model: 'legacy-model' } },
          },
        },
      })
    ).toThrow(/Unknown provider: 'removed-provider'/);
    expect(
      readRunModelBindingsMetadata(providerRegistry, {
        model_bindings: {
          ...value,
          overrides: {
            tiers: { large: { provider: 'pi', model: ' openai/ gpt-5 ' } },
          },
        },
      })?.overrides.tiers?.large
    ).toEqual({ provider: 'pi', model: 'openai/gpt-5' });
    expect(() =>
      readRunModelBindingsMetadata(providerRegistry, {
        model_bindings: {
          ...value,
          overrides: {
            tiers: {
              large: {
                provider: 'codex',
                model: 'gpt-5.6',
                thinking: { type: 'enabled', budgetTokens: 1_000 },
              },
            },
          },
        },
      })
    ).toThrow(/thinking:.*effort:/);
    expect(() =>
      readRunModelBindingsMetadata(providerRegistry, {
        model_bindings: {
          ...value,
          overrides: {
            tiers: {
              large: {
                provider: NO_EFFORT,
                model: 'claude-sonnet-4-6',
                effort: 'ultra',
              },
            },
          },
        },
      })
    ).toThrow(/cannot apply effort to provider 'no-effort'/);
  });
});

describe('buildAiProfile — reserved name validation', () => {
  test('rejects reserved "small" in globalAliases', () => {
    expect(() =>
      buildAiProfile('claude', {
        globalAliases: { small: { provider: 'claude', model: 'opus' } },
      })
    ).toThrow(/reserved/);
  });

  test('error message names the offending tier keyword', () => {
    expect(() =>
      buildAiProfile('claude', {
        globalAliases: { small: { provider: 'claude', model: 'opus' } },
      })
    ).toThrow(/'small'/);
  });

  test('rejects alias entry with empty provider', () => {
    expect(() =>
      buildAiProfile('claude', {
        repoAliases: { '@bad': { provider: '', model: 'opus' } },
      })
    ).toThrow(/provider/);
  });

  test('rejects alias entry with empty model', () => {
    expect(() =>
      buildAiProfile('claude', {
        repoAliases: { '@bad': { provider: 'claude', model: '' } },
      })
    ).toThrow(/model/);
  });

  test('rejects alias key without @ prefix', () => {
    expect(() =>
      buildAiProfile('claude', {
        repoAliases: { cheap: { provider: 'claude', model: 'haiku' } },
      })
    ).toThrow(/'@cheap'/);
  });
});

describe('resolveModelSpec — tier classification', () => {
  test("'large' returns preset for large tier", () => {
    const profile = buildAiProfile('claude');
    const spec = resolveModelSpec(profile, 'large');
    expect(spec).toEqual({ provider: 'claude', model: 'opus' });
  });

  test("'small' returns preset for small tier", () => {
    const profile = buildAiProfile('claude');
    const spec = resolveModelSpec(profile, 'small');
    expect(spec).toEqual({ provider: 'claude', model: 'haiku' });
  });
});

describe('resolveModelSpec — tier fallback chains', () => {
  function profileWithTiers(
    tiers: Partial<Record<'small' | 'medium' | 'large', string>>
  ): ResolvedAiProfile {
    const aliases: Record<string, ModelAliasPreset> = {};
    for (const [tier, model] of Object.entries(tiers)) {
      if (model) aliases[tier] = { provider: 'claude', model };
    }
    return { defaultProvider: 'claude', aliases };
  }

  test('only small configured → large falls back to small', () => {
    const profile = profileWithTiers({ small: 'haiku' });
    expect(resolveModelSpec(profile, 'large')).toEqual({
      provider: 'claude',
      model: 'haiku',
    });
  });

  test('only small configured → medium falls back to small', () => {
    const profile = profileWithTiers({ small: 'haiku' });
    expect(resolveModelSpec(profile, 'medium')).toEqual({
      provider: 'claude',
      model: 'haiku',
    });
  });

  test('small and medium configured → large falls back to medium', () => {
    const profile = profileWithTiers({ small: 'haiku', medium: 'sonnet' });
    expect(resolveModelSpec(profile, 'large')).toEqual({
      provider: 'claude',
      model: 'sonnet',
    });
  });

  test('only large configured → small falls back to large', () => {
    const profile = profileWithTiers({ large: 'opus' });
    expect(resolveModelSpec(profile, 'small')).toEqual({
      provider: 'claude',
      model: 'opus',
    });
  });

  test('only large configured → medium falls back to large', () => {
    const profile = profileWithTiers({ large: 'opus' });
    expect(resolveModelSpec(profile, 'medium')).toEqual({
      provider: 'claude',
      model: 'opus',
    });
  });

  test('large and small configured (no medium) → medium prefers large', () => {
    const profile = profileWithTiers({ small: 'haiku', large: 'opus' });
    expect(resolveModelSpec(profile, 'medium')).toEqual({
      provider: 'claude',
      model: 'opus',
    });
  });

  test('no tier aliases in profile → throws with actionable message', () => {
    const profile: ResolvedAiProfile = {
      defaultProvider: 'newprovider',
      aliases: {},
    };
    expect(() => resolveModelSpec(profile, 'large')).toThrow(
      /Tier 'large'.*newprovider.*tiers\.large'/
    );
  });
});

describe('resolveModelSpec — @custom alias', () => {
  test('known @alias returns preset from profile', () => {
    const profile = buildAiProfile('claude', {
      repoAliases: {
        '@cheap': { provider: 'claude', model: 'haiku' },
      },
    });
    expect(resolveModelSpec(profile, '@cheap')).toEqual({
      provider: 'claude',
      model: 'haiku',
    });
  });

  test('unknown @alias throws listing defined aliases', () => {
    const profile = buildAiProfile('claude', {
      repoAliases: {
        '@cheap': { provider: 'claude', model: 'haiku' },
      },
    });
    expect(() => resolveModelSpec(profile, '@unknown')).toThrow(/Unknown alias '@unknown'/);
    expect(() => resolveModelSpec(profile, '@unknown')).toThrow(/@cheap/);
  });

  test('unknown @alias with empty alias map throws listing "(none)"', () => {
    const profile: ResolvedAiProfile = {
      defaultProvider: 'newprovider',
      aliases: {},
    };
    expect(() => resolveModelSpec(profile, '@unknown')).toThrow(/\(none\)/);
  });
});

describe('resolveModelSpec — literal pass-through', () => {
  const emptyProfile: ResolvedAiProfile = {
    defaultProvider: 'claude',
    aliases: {},
  };

  test("'opus' returns { literal: 'opus' }", () => {
    expect(resolveModelSpec(emptyProfile, 'opus')).toEqual({ literal: 'opus' });
  });

  test('literal pass-through ignores configured tier defaults', () => {
    const profile = buildAiProfile('claude');
    // bare literal — not a tier keyword, no @ prefix → pass-through verbatim
    expect(resolveModelSpec(profile, 'sonnet-3.5')).toEqual({ literal: 'sonnet-3.5' });
  });
});

describe('isLiteralSpec type guard', () => {
  test('returns true for { literal: ... }', () => {
    expect(isLiteralSpec({ literal: 'foo' })).toBe(true);
  });

  test('returns false for a ModelAliasPreset', () => {
    expect(isLiteralSpec({ provider: 'claude', model: 'opus' })).toBe(false);
  });
});

// #2556: one vocabulary, gated by one capability flag. Before this, effort
// "routed" only on Claude and Codex, each with its own enum, so a tier's
// `effort` was silently dropped on Pi — which does have the control.
describe('validEffortsForProvider', () => {
  test('returns the one ladder for every provider with a reasoning control', () => {
    for (const provider of ['claude', 'codex', 'pi']) {
      expect(validEffortsForProvider(providerRegistry, provider)).toEqual(EFFORT_LEVELS);
    }
  });

  test('returns null for a provider with no reasoning control', () => {
    expect(validEffortsForProvider(providerRegistry, NO_EFFORT)).toBeNull();
  });

  test('returns null for an unregistered provider rather than throwing', () => {
    // getProviderCapabilities throws on an unknown id.
    expect(validEffortsForProvider(providerRegistry, 'not-a-provider')).toBeNull();
  });
});

// The one decider of what `archon ai tier|alias set` and the settings routes may store.
describe('checkPresetEntry', () => {
  const check = (entry: { provider: string; model: string; effort?: string }) =>
    checkPresetEntry(providerRegistry, "tier 'large'", entry);

  test('refuses an unregistered provider, naming the entry', () => {
    expect(check({ provider: 'bogus', model: 'x' })).toEqual({
      ok: false,
      error: `tier 'large': ${missingProviderMessage(providerRegistry, 'bogus')}`,
    });
  });

  test.each(['extreme', ''])('refuses the effort %j and lists the valid ones', effort => {
    expect(check({ provider: 'claude', model: 'opus', effort })).toEqual({
      ok: false,
      error: `tier 'large': effort: Invalid option: expected one of ${EFFORT_LEVELS.map(level => `"${level}"`).join('|')}`,
    });
  });

  test('refuses an effort on a provider with no reasoning control', () => {
    expect(check({ provider: NO_EFFORT, model: 'x', effort: 'high' })).toEqual({
      ok: false,
      error: "Provider 'no-effort' does not support effort (tier 'large').",
    });
  });

  test('returns only the fields an entry has', () => {
    const entry = { provider: 'claude', model: 'opus' };
    expect(check({ ...entry, extra: 1 } as typeof entry)).toStrictEqual({ ok: true, entry });
    expect(check({ ...entry, effort: 'high' })).toStrictEqual({
      ok: true,
      entry: { ...entry, effort: 'high' },
    });
  });
});

// The one gate the DAG executor and the chat orchestrator share. When they each
// hand-rolled it, "must stay in step" was a comment; here it is a call.
describe('resolvePresetEffort', () => {
  test('accepts a rung on a provider that has the control', () => {
    expect(resolvePresetEffort(providerRegistry, 'codex', 'minimal')).toEqual({ ok: true });
    expect(resolvePresetEffort(providerRegistry, 'pi', 'max')).toEqual({ ok: true });
  });

  test('rejects as unsupported when the provider has no reasoning control', () => {
    expect(resolvePresetEffort(providerRegistry, NO_EFFORT, 'high')).toEqual({
      ok: false,
      reason: 'unsupported',
      valid: null,
    });
  });

  test('rejects as unknown, and reports the vocabulary, for a non-rung', () => {
    const decision = resolvePresetEffort(providerRegistry, 'claude', 'extreme');
    expect(decision.ok).toBe(false);
    if (decision.ok) throw new Error('expected a rejection');
    expect(decision.reason).toBe('unknown');
    expect(decision.valid).toEqual(EFFORT_LEVELS);
  });
});

describe('isEffortValidForProvider', () => {
  test('rejects a value that is not a rung', () => {
    expect(isEffortValidForProvider(providerRegistry, 'claude', 'extreme')).toBe(false);
  });

  test('accepts anything for a provider with no vocabulary to validate against', () => {
    expect(isEffortValidForProvider(providerRegistry, NO_EFFORT, 'ultra')).toBe(true);
  });
});

test('a missing maintained prefix cannot fall through to Pi vendor model ownership', () => {
  const available = providerRegistry.list().filter(provider => provider.id !== 'claude');
  const providers: ProviderRegistry = {
    get: id => available.find(provider => provider.id === id),
    list: () => available,
  };
  const profile = buildAiProfile('codex');
  expect(() =>
    resolveRunModelOverrides(providers, profile, { tiers: { large: 'claude/sonnet' } })
  ).toThrow('archon provider add claude');
});

describe('model preference lists', () => {
  const profile = buildAiProfile('claude', {
    repoAliases: { '@reviewer': { provider: 'codex', model: 'gpt-5.5' } },
  });

  test('the schema accepts @aliases ending in a tier or model id', () => {
    expect(modelRefSchema.safeParse(['@review-seams', '@reviewer', 'medium']).success).toBe(true);
    expect(modelRefSchema.safeParse(['@implementer', 'claude-opus-5-5']).success).toBe(true);
    expect(modelRefSchema.safeParse('large').success).toBe(true);
  });

  test('the schema rejects lists that might not resolve or have dead entries', () => {
    expect(modelRefSchema.safeParse(['@reviewer', '@implementer']).success).toBe(false);
    expect(modelRefSchema.safeParse(['medium', '@reviewer', 'large']).success).toBe(false);
    expect(modelRefSchema.safeParse(['medium']).success).toBe(false);
  });

  test('the first configured alias wins', () => {
    expect(selectModelRef(['@review-seams', '@reviewer', 'medium'], profile)).toBe('@reviewer');
    const withLens = buildAiProfile('claude', {
      repoAliases: {
        '@reviewer': { provider: 'codex', model: 'gpt-5.5' },
        '@review-seams': { provider: 'claude', model: 'opus' },
      },
    });
    expect(selectModelRef(['@review-seams', '@reviewer', 'medium'], withLens)).toBe(
      '@review-seams'
    );
  });

  test('a list with no configured alias, or no profile, selects its final entry', () => {
    expect(selectModelRef(['@implementer', 'large'], profile)).toBe('large');
    expect(selectModelRef(['@reviewer', 'medium'])).toBe('medium');
    expect(selectModelRef('@reviewer', profile)).toBe('@reviewer');
  });
});

describe('resolveInstallModel', () => {
  const fast = { '@fast': { provider: 'codex', model: 'gpt-5.5', effort: 'low' as const } };
  const profile = buildAiProfile('claude', { globalAliases: fast });

  test('a literal model stays on its provider', () => {
    expect(resolveInstallModel(profile, 'claude', 'sonnet')).toEqual({
      provider: 'claude',
      model: 'sonnet',
    });
  });

  test('an alias names its preset provider and model', () => {
    expect(resolveInstallModel(profile, 'claude', '@fast')).toEqual({
      provider: 'codex',
      model: 'gpt-5.5',
      preset: fast['@fast'],
    });
  });

  test('a tier resolves through the tier chain', () => {
    const { preset } = resolveInstallModel(profile, 'claude', 'large');
    expect(preset).toEqual(profile.aliases.large);
  });

  test.each([
    ['an unknown alias', profile, '@missing'],
    ['a tier nothing sets', buildAiProfile('pi'), 'large'],
  ])('%s is refused, naming the setting', (_case, inProfile, model) => {
    const refused = (() => {
      try {
        return resolveInstallModel(inProfile, 'claude', model);
      } catch (error) {
        return error;
      }
    })();
    expect(refused).toBeInstanceOf(InstallModelError);
    expect((refused as Error).message).toContain(`assistants.claude.model '${model}'`);
  });
});
