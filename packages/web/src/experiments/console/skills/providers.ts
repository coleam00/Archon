import { requestJson } from '../lib/http';
import type { components } from '@/lib/api.generated';
import type { ModelEffortSelection, SettingsScope } from '../primitives/settings';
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

export async function validateModelEfforts(
  scope: SettingsScope,
  entries: readonly (ModelEffortSelection | null | undefined)[]
): Promise<void> {
  const selections = entries.filter((row): row is Required<ModelEffortSelection> =>
    Boolean(row?.effort)
  );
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
    const levels = catalog.models.find(entry => entry.id === model)?.effortLevels;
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
