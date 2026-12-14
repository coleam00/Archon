import type { components } from '@/lib/api.generated';

/**
 * Model tier names. They come from the generated `TiersConfig`, which the server
 * builds from the engine's `TIER_NAMES`.
 */
export type TierName = keyof components['schemas']['TiersConfig'];

// A record over every `TierName`: a tier the server adds or removes fails this
// file's type-check until it is listed here. Key order is the display order.
const TIERS: Record<TierName, true> = { small: true, medium: true, large: true };
export const TIER_ORDER = Object.keys(TIERS) as readonly TierName[];

/**
 * A copy of `aliasNameError` in `@archon/workflows/model-validation`, the one
 * rule for a custom alias name, so a bad name never costs a round trip. The web
 * bundle cannot import the engine; `scripts/alias-name-parity.test.ts` keeps this
 * copy identical in verdict and message.
 */
export function aliasNameError(name: string): string | null {
  if ((TIER_ORDER as readonly string[]).includes(name)) {
    return `Alias name '${name}' is reserved (small/medium/large are tier keywords). Use a different name.`;
  }
  if (!name.startsWith('@') || name === '@') {
    const bare = name.startsWith('@') ? name.slice(1) : name;
    return `Alias name '${name}' must be '@' followed by a name (e.g. '@${bare || 'fast'}').`;
  }
  return null;
}
