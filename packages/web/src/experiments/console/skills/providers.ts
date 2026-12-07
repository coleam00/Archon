import { requestJson } from '../lib/http';
import { catalogModelId } from '../lib/model-options';
import type { components } from '@/lib/api.generated';
import type { ModelBindings, ModelEffortSelection, SettingsScope } from '../primitives/settings';
import { getSettled, loadIfNeeded } from '../store/cache';
import { K } from '../store/keys';

/** Registered AI providers — drives the default-assistant picker + per-provider model rows. */
export type ProviderInfo = components['schemas']['ProviderInfo'];

export function listProviders(): Promise<ProviderInfo[]> {
  return requestJson('/api/providers', 'get').then(r => r.providers);
}

export type ProviderModelCatalog = components['schemas']['ProviderModelCatalogResponse'];

export function listProviderModels(
  providerId: string,
  scope: SettingsScope
): Promise<ProviderModelCatalog> {
  return requestJson('/api/providers/{providerId}/model-catalog', 'get', {
    params: { providerId },
    query: { scope },
  });
}

/** Compare the values the PATCH would write with their exact stored spelling. */
export async function validatedModelPatch<T extends ModelEffortSelection>(
  scope: SettingsScope,
  entries: Readonly<Record<string, T>>,
  baseline: ModelBindings
): Promise<Record<string, T | null>> {
  const patch: Record<string, T | null> = {};
  const selections: Required<ModelEffortSelection>[] = [];
  for (const [key, entry] of Object.entries(entries)) {
    const saved = baseline[key];
    if (
      saved?.provider === entry.provider &&
      saved.model === entry.model &&
      saved.effort === entry.effort
    )
      continue;
    patch[key] = entry;
    if (entry.effort) {
      const model = entry.model.trim();
      if (!model)
        throw new Error(
          `Enter an explicit model ID to verify ${entry.effort} effort, or clear the effort.`
        );
      selections.push({ provider: entry.provider, model, effort: entry.effort });
    }
  }
  for (const key of Object.keys(baseline)) {
    if (!Object.hasOwn(entries, key)) patch[key] = null;
  }
  await validateModelEfforts(scope, selections);
  return patch;
}

async function validateModelEfforts(
  scope: SettingsScope,
  selections: readonly Required<ModelEffortSelection>[]
): Promise<void> {
  const providers = new Set(selections.map(row => row.provider));
  await Promise.all(
    [...providers].map(provider =>
      loadIfNeeded(K.providerModelCatalog(provider, scope), () =>
        listProviderModels(provider, scope)
      )
    )
  );

  // A refresh or credential change can supersede one provider while another is loading.
  // Read every result in the same synchronous pass after all the requested reads have settled.
  for (const { provider, model, effort } of selections) {
    const catalog = getSettled<ProviderModelCatalog>(K.providerModelCatalog(provider, scope));
    if (catalog?.status === 'unsupported') continue;
    if (catalog?.status !== 'ready') {
      throw new Error(
        `Could not verify reasoning levels for ${model}. Retry the model lookup or clear the effort.`
      );
    }
    const lookupId = catalogModelId(provider, model);
    const levels = catalog.models.find(entry => entry.id === lookupId)?.effortLevels;
    if (levels === undefined || levels.some(level => level === effort)) continue;
    const next =
      levels.length === 0 ? 'clear the effort' : `choose ${levels.join(', ')} or clear the effort`;
    throw new Error(`Model ${model} does not support ${effort} effort. Please ${next}.`);
  }
}

export type PiModelInfo = components['schemas']['PiModelInfo'];

/** Best-effort: the server returns `{ models: [] }` when the catalog can't load. */
export function listPiModels(): Promise<PiModelInfo[]> {
  return requestJson('/api/providers/pi/models', 'get').then(r => r.models);
}
