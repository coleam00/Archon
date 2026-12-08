import { requestJson } from '../lib/http';
import type { components } from '@/lib/api.generated';

/** Registered AI providers — drives the default-assistant picker + per-provider model rows. */
export type ProviderInfo = components['schemas']['ProviderInfo'];

export function listProviders(): Promise<ProviderInfo[]> {
  return requestJson('/api/providers', 'get').then(r => r.providers);
}

export type PiModelInfo = components['schemas']['PiModelInfo'];

/** Best-effort: the server returns `{ models: [] }` when the catalog can't load. */
export function listPiModels(): Promise<PiModelInfo[]> {
  return requestJson('/api/providers/pi/models', 'get').then(r => r.models);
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
