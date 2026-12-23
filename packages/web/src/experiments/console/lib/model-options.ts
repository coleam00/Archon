/**
 * Pure helpers for the Settings model fields (Defaults, Model Tiers, Aliases). Every suggestion
 * comes from the selected provider's listing for the scope being edited
 * (GET /api/providers/{id}/models); the web client keeps no model list of its own. Pickers
 * GUIDE, they never GATE: a typed model ID is always saved as typed.
 */
import type { ProviderInfo, ProviderModel, ProviderModelCatalog } from '../skills';

/** One suggestion in a model picker dropdown. */
export interface ModelOption {
  /** What picking the option writes into the model field. */
  value: string;
  /** Muted metadata rendered under the value (the model's reasoning levels). */
  hint?: string;
}

/** The models a listing reported; undefined while it loads or when it listed none. */
export function listedModels(
  catalog: ProviderModelCatalog | undefined
): readonly ProviderModel[] | undefined {
  return catalog?.state === 'models' ? catalog.models : undefined;
}

/**
 * The listing that constrains a model field: none when the latest lookup failed, since the listing
 * kept from before it may be stale. The picker's suggestions and effort levels read it through this.
 */
export function constrainingCatalog(lookup: {
  data: ProviderModelCatalog | undefined;
  error: Error | undefined;
}): ProviderModelCatalog | undefined {
  return lookup.error === undefined ? lookup.data : undefined;
}

// ---------------------------------------------------------------------------
// Effort. GET /api/providers carries the core-owned ladder for every provider
// that accepts it; GET /api/providers/{id}/models carries, per listed model, the
// levels it may be saved with (`effortLevels`). The server owns that rule.
// ---------------------------------------------------------------------------

export type EffortOption = NonNullable<ProviderInfo['effortLevels']>[number];

/**
 * The effort ladder an agent's tier/alias `effort` accepts, or null when the agent has no
 * reasoning control: null hides the field instead of offering a no-op input.
 */
export function effortOptionsForAgent(
  agentId: string,
  providers: readonly Pick<ProviderInfo, 'id' | 'effortLevels'>[]
): readonly EffortOption[] | null {
  const provider = providers.find(p => p.id === agentId);
  return provider?.effortLevels ?? null;
}

/**
 * The levels `modelId` may be saved with: the listed model's `effortLevels` as the server
 * computed them, else the provider's whole ladder (a model the listing does not name).
 */
export function effortOptionsForModel(
  ladder: readonly EffortOption[] | null,
  catalog: ProviderModelCatalog | undefined,
  modelId: string
): readonly EffortOption[] | null {
  if (ladder === null) return null;
  const id = modelId.trim();
  return listedModels(catalog)?.find(m => m.id === id)?.effortLevels ?? ladder;
}

/** Whether `effort` may be saved: blank, or one of the offered levels (null: no control to check). */
export function effortOffered(effort: string, offered: readonly EffortOption[] | null): boolean {
  return effort === '' || offered === null || offered.some(l => l === effort);
}

/**
 * Carry an effort value across a provider switch: keep it when the new agent takes effort at
 * all, clear it otherwise (agents with no effort concept hide the field, where a stale value
 * would be invisible state).
 */
export function normalizeEffortForAgent(
  agentId: string,
  effort: string,
  providers: readonly Pick<ProviderInfo, 'id' | 'effortLevels'>[]
): EffortOption | '' {
  const valid = effortOptionsForAgent(agentId, providers);
  return valid?.find(v => v === effort) ?? '';
}

// ---------------------------------------------------------------------------
// Search.
// ---------------------------------------------------------------------------

/** A model's reasoning levels as a hint; undefined when it reports none. */
export function reasoningHint(m: ProviderModel): string | undefined {
  return m.reasoningLevels?.length ? `reasoning: ${m.reasoningLevels.join(' · ')}` : undefined;
}

export interface CatalogOptions {
  options: ModelOption[];
  /** Every model the query matches (`options` stops at the limit). */
  matchTotal: number;
}

/**
 * Suggestions for a model field. The field's text is the query, matched case-insensitively
 * against id and label. A value that is exactly a listed id shows the whole list, so the field
 * stays browsable after a pick.
 */
export function catalogOptions(
  models: readonly ProviderModel[],
  query: string,
  limit: number
): CatalogOptions {
  const q = query.trim().toLowerCase();
  const picked = models.some(m => m.id === query.trim());
  const matches =
    q === '' || picked
      ? models
      : models.filter(m => m.id.toLowerCase().includes(q) || m.label.toLowerCase().includes(q));
  return {
    options: matches.slice(0, limit).map(m => ({ value: m.id, hint: reasoningHint(m) })),
    matchTotal: matches.length,
  };
}
