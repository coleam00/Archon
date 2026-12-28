import { requestJson } from '../lib/http';
import type { components } from '@/lib/api.generated';

/** Registered AI providers — drives the default-assistant picker + per-provider model rows. */
export type ProviderInfo = components['schemas']['ProviderInfo'];

export function listProviders(): Promise<ProviderInfo[]> {
  return requestJson('/api/providers', 'get').then(r => r.providers);
}

export type ProviderModel = components['schemas']['ProviderModel'];
export type ProviderModelCatalog = components['schemas']['ProviderModelCatalog'];

/**
 * The models a provider's connection for `scope` offers: the install's own login, or the
 * install's chosen stored credentials. A failed lookup is `failed` with its reason. The
 * server keeps a listing for a few minutes; `fresh` asks the provider again.
 */
export function listProviderModels(
  id: string,
  scope: components['schemas']['ModelCatalogScope'],
  fresh = false
): Promise<ProviderModelCatalog> {
  return requestJson('/api/providers/{id}/models', 'get', {
    params: { id },
    query: fresh ? { scope, fresh: 'true' } : { scope },
  });
}

/** The provider's own answer about its native login (CLI login, auth file or env). */
export type CredentialStatus = components['schemas']['CredentialStatus'];

/**
 * Run an agent's own credential check. It can start the provider process, so it runs
 * only on request; GET /api/auth/providers reports such an agent as `not_checked`.
 */
export function checkAgentCredential(id: string): Promise<CredentialStatus> {
  return requestJson('/api/providers/{id}/credential-check', 'post', { params: { id } });
}
