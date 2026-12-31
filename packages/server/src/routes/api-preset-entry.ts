import type { AliasesPatch, TiersPatch } from '@archon/core';
import { providerRegistry } from '@archon/providers';
import { TIER_NAMES, aliasNameError, checkPresetEntry } from '@archon/workflows/model-validation';

/** What a settings write may store, or why it is refused: the text of the first bad entry. */
type CheckedPatch<T> = { patch: T } | { refusal: string };

/** Check the tiers a settings write names, the install's or a person's. `null` unsets a tier. */
export function checkTiersPatch(tiers: TiersPatch): CheckedPatch<TiersPatch> {
  const patch: TiersPatch = {};
  for (const tier of TIER_NAMES) {
    const entry = tiers[tier];
    if (entry === undefined) continue;
    if (entry === null) {
      patch[tier] = null;
      continue;
    }
    const checked = checkPresetEntry(providerRegistry, `tier '${tier}'`, entry);
    if (!checked.ok) return { refusal: checked.error };
    patch[tier] = checked.entry;
  }
  return { patch };
}

/** Check the aliases a settings write names, the install's or a person's. `null` unsets an alias. */
export function checkAliasesPatch(aliases: AliasesPatch): CheckedPatch<AliasesPatch> {
  const patch: AliasesPatch = {};
  for (const [name, entry] of Object.entries(aliases)) {
    // '@' alone was accepted before the rule refused it, so unsetting it stays allowed.
    const nameRefusal = entry === null && name === '@' ? null : aliasNameError(name);
    if (nameRefusal) return { refusal: nameRefusal };
    if (entry === null) {
      patch[name] = null;
      continue;
    }
    const checked = checkPresetEntry(providerRegistry, `alias '${name}'`, entry);
    if (!checked.ok) return { refusal: checked.error };
    patch[name] = checked.entry;
  }
  return { patch };
}
