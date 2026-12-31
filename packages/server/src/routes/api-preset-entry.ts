import type { AliasesPatch, TiersPatch } from '@archon/core';
import { missingProviderMessage } from '@archon/provider-contract';
import { isRegisteredProvider, providerRegistry } from '@archon/providers';
import {
  TIER_NAMES,
  aliasNameError,
  validEffortsForProvider,
} from '@archon/workflows/model-validation';
import type { EffortLevel } from '@archon/workflows/schemas/effort';

/** Validate a tier/alias entry's provider + effort. Returns an error message or null. */
function validatePresetEntry(
  label: string,
  entry: { provider: string; model: string; effort?: EffortLevel }
): string | null {
  if (!isRegisteredProvider(entry.provider)) {
    return `${label}: ${missingProviderMessage(providerRegistry, entry.provider)}`;
  }
  if (entry.effort !== undefined) {
    const validEfforts = validEffortsForProvider(providerRegistry, entry.provider);
    if (validEfforts === null) {
      return `Provider '${entry.provider}' does not support effort (${label}).`;
    }
    if (!validEfforts.includes(entry.effort)) {
      return (
        `Invalid effort '${entry.effort}' for provider '${entry.provider}' (${label}). ` +
        `Valid: ${validEfforts.join(', ')}`
      );
    }
  }
  return null;
}

function toCleanEntry(entry: { provider: string; model: string; effort?: EffortLevel }): {
  provider: string;
  model: string;
  effort?: EffortLevel;
} {
  return {
    provider: entry.provider,
    model: entry.model,
    ...(entry.effort !== undefined ? { effort: entry.effort } : {}),
  };
}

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
    const refusal = validatePresetEntry(`tier '${tier}'`, entry);
    if (refusal) return { refusal };
    patch[tier] = toCleanEntry(entry);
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
    const refusal = validatePresetEntry(`alias '${name}'`, entry);
    if (refusal) return { refusal };
    patch[name] = toCleanEntry(entry);
  }
  return { patch };
}
