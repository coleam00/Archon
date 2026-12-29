/**
 * Tier refs (`small` / `medium` / `large`): the fallback chain a tier resolves through,
 * the error and setup guidance when it resolves to nothing, and the alias-name rule that
 * keeps a custom alias from taking a tier's name.
 */
import { errorWithFixes } from '@archon/paths/error-fixes';
import { NoDefaultProviderError } from '@archon/provider-contract';
import {
  TIER_NAMES,
  type ModelAliasPreset,
  type ResolvedAiProfile,
  type TierName,
} from './schemas/model-binding';

/**
 * Per-tier fallback order. When a workflow asks for `large` but the install
 * has only `small` configured, we walk this chain and pick the first match.
 * Order rationale: prefer a "near miss" in capability over an unrelated tier,
 * but never throw when ANY tier alias exists.
 */
const TIER_FALLBACK: Record<TierName, readonly TierName[]> = {
  large: ['large', 'medium', 'small'],
  medium: ['medium', 'large', 'small'], // prefer over-capable (large) when both sides missing
  small: ['small', 'medium', 'large'],
};

/** True when `value` is one of the reserved tier keywords (small/medium/large). */
export function isTierName(value: string): value is TierName {
  return (TIER_NAMES as readonly string[]).includes(value);
}

// The two halves of the alias-name rule. Every message that states the rule is built from
// these, so the named refusals and the nameless one cannot disagree.
const ALIAS_PREFIX_RULE = "'@' followed by a name";
const RENAME_ALIAS = 'Use a different name.';
const TIER_KEYWORDS_RULE = `${TIER_NAMES.join('/')} are tier keywords`;

/**
 * The one rule for a custom alias name: not a tier keyword, and `@` followed by
 * a name. Returns the refusal message, or null for a valid name. Every surface
 * that defines an alias (config layers, run overrides, CLI, server routes,
 * stored prefs) checks names with this. The console carries a copy because the
 * web bundle cannot import the engine; `scripts/alias-name-parity.test.ts` keeps
 * that copy identical.
 */
export function aliasNameError(name: string): string | null {
  if (isTierName(name)) {
    return `Alias name '${name}' is reserved (${TIER_KEYWORDS_RULE}). ${RENAME_ALIAS}`;
  }
  if (!name.startsWith('@') || name === '@') {
    const bare = name.startsWith('@') ? name.slice(1) : name;
    return `Alias name '${name}' must be ${ALIAS_PREFIX_RULE} (e.g. '@${bare || 'fast'}').`;
  }
  return null;
}

/** Throws {@link aliasNameError}'s refusal. */
export function assertAliasName(name: string): void {
  const error = aliasNameError(name);
  if (error !== null) throw errorWithFixes(error, isTierName(name) ? [RENAME_ALIAS] : []);
}

/**
 * The rule without a name, for a refusal that must not echo the name it refuses: a stored
 * key may be a value typed in the wrong place.
 */
export const ALIAS_NAME_RULE = `An alias name is ${ALIAS_PREFIX_RULE}, not a tier name (${TIER_KEYWORDS_RULE})`;

/**
 * A tier resolved to nothing — no configured preset, no built-in default. This
 * is authored configuration guidance, not a runtime fault: consumers that
 * format errors for users (core's classifyAndFormatError) deliver instances
 * verbatim so the CLI command, console panel, and docs pointers survive. The
 * message is shown as is, also on public threads: name no server path in it. `purpose` names
 * what needed the tier ("chat", "conversation titles"), so the operator learns which tier to
 * set and why.
 */
export class TierResolutionError extends Error {
  readonly fixes: readonly string[];

  constructor(tier: TierName, provider: string, purpose?: string) {
    const need =
      purpose === undefined
        ? `Tier '${tier}' has no configured preset and no built-in default for provider '${provider}'.`
        : `The '${tier}' model tier (used for ${purpose}) is not set for provider '${provider}'.`;
    const fix = tierSetupInstructions(tier, provider);
    super(
      `${need} Built-in tier defaults exist only for claude and codex; every other provider must configure its own. ${fix}`
    );
    this.name = 'TierResolutionError';
    this.fixes = [fix];
  }
}

/** The console page whose Model Tiers section sets tiers. */
export const TIER_SETTINGS_PATH = '/console/settings';
export const TIER_DOCS_URL =
  'https://archon.diy/getting-started/ai-assistants/#named-credentials-and-ai-settings';

/**
 * Where an operator sets a tier: the console Settings page, the CLI, or
 * config.yaml. One wording, shared by the tier error and `archon setup`.
 */
export function tierSetupInstructions(tier: TierName | '<tier>', provider: string): string {
  return (
    `Set ${tier === '<tier>' ? 'tiers' : `the '${tier}' tier`} in the console Settings page (${TIER_SETTINGS_PATH} -> Model Tiers), ` +
    `with 'archon ai tier set ${tier} ${provider} <model>', ` +
    `or as 'tiers.${tier === '<tier>' ? 'small/medium/large' : tier}' in .archon/config.yaml. Docs: ${TIER_DOCS_URL}`
  );
}

/**
 * Resolve a tier ref against the profile, reporting WHICH tier in the
 * fallback chain actually matched — `matchedTier !== requested` means the
 * requested tier is unset and a sibling preset was used. Callers that want
 * to surface a non-blocking "tier fell back" nudge use this; everything
 * else keeps the simpler {@link resolveModelSpec}.
 */
export function resolveTierWithFallback(
  profile: ResolvedAiProfile,
  tier: TierName
): { preset: ModelAliasPreset; matchedTier: TierName } {
  const found = findTierPreset(profile, tier);
  if (found) return found;
  if (profile.defaultProvider === undefined) throw new NoDefaultProviderError();
  throw new TierResolutionError(tier, profile.defaultProvider);
}

/**
 * The preset `profile` binds a tier or `@alias` name to. Throws when only the user's
 * preferences could say, or they bind the name, and they cannot be used. Every lookup goes
 * through here.
 */
export function findPreset(profile: ResolvedAiProfile, name: string): ModelAliasPreset | undefined {
  const unusable = profile.unusableUserBindings?.[name];
  if (unusable) throw unusable;
  const preset = profile.aliases[name];
  if (preset === undefined && profile.userPrefsError) throw profile.userPrefsError;
  return preset;
}

export function findTierPreset(
  profile: ResolvedAiProfile,
  tier: TierName
): { preset: ModelAliasPreset; matchedTier: TierName } | undefined {
  for (const candidate of TIER_FALLBACK[tier]) {
    const preset = findPreset(profile, candidate);
    if (preset) return { preset, matchedTier: candidate };
  }
  return undefined;
}
