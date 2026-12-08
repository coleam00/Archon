import { buildAiProfile, TIER_NAMES, type TierName } from '@archon/workflows/model-validation';

const TIER_HINTS: Record<TierName, string> = {
  large: 'most capable',
  medium: 'balanced',
  small: 'fastest',
};

/**
 * Setup's suggested chat models for `provider`: its built-in tier models,
 * largest first. A provider without built-in tiers gets none.
 */
export function defaultChatModelOptions(provider: string): { value: string; hint: string }[] {
  const { aliases } = buildAiProfile(provider);
  return [...TIER_NAMES].reverse().flatMap(tier => {
    const preset = aliases[tier];
    return preset ? [{ value: preset.model, hint: TIER_HINTS[tier] }] : [];
  });
}
