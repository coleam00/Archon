import { buildAiProfile, type TierName } from '@archon/workflows/model-validation';

interface TierPresentation {
  order: readonly TierName[];
  hints?: Partial<Record<TierName, string>>;
}

/** Largest first, without hints, for a provider with no presentation of its own. */
const DEFAULT_PRESENTATION: TierPresentation = { order: ['large', 'medium', 'small'] };

/**
 * How setup presents a provider's tier models. It names tiers, never models:
 * the models come from the tier defaults. Claude leads with its medium tier
 * because that is the model the Claude SDK uses when none is set.
 */
const PRESENTATION: Partial<Record<string, TierPresentation>> = {
  claude: {
    order: ['medium', 'large', 'small'],
    hints: { medium: 'balanced (SDK default)', large: 'most capable', small: 'fastest' },
  },
};

/**
 * Setup's suggested chat models for `provider`: its built-in tier models.
 * A provider without built-in tiers gets none.
 */
export function defaultChatModelOptions(provider: string): { value: string; hint?: string }[] {
  const { aliases } = buildAiProfile(provider);
  const { order, hints } = PRESENTATION[provider] ?? DEFAULT_PRESENTATION;
  return order.flatMap(tier => {
    const preset = aliases[tier];
    if (!preset) return [];
    const hint = hints?.[tier];
    return [{ value: preset.model, ...(hint ? { hint } : {}) }];
  });
}
