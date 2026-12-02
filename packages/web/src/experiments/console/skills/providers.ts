import { requestJson } from '../lib/http';
import type { components } from '@/lib/api.generated';
import type { SettingsScope } from '../primitives/settings';
import { prefetch } from '../store/cache';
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

export function prefetchProviderModels(providerId: string, scope: SettingsScope): void {
  if (providerId === '') return;
  prefetch(K.providerModelCatalog(providerId, scope), () => listProviderModels(providerId, scope));
}

export type PiModelInfo = components['schemas']['PiModelInfo'];

/** Best-effort: the server returns `{ models: [] }` when the catalog can't load. */
export function listPiModels(): Promise<PiModelInfo[]> {
  return requestJson('/api/providers/pi/models', 'get').then(r => r.models);
}
