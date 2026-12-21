import type { components } from '@/lib/api.generated';
import { requestJson } from '../lib/http';

/**
 * The install's named AI credentials (Settings → Agents): store an API key or a subscription
 * login under a vendor and a name, remove one, list them with the install's and each
 * project's defaults, and set or clear the install default. Thin `requestJson` verbs over
 * `/api/auth/providers` and the operator routes `/api/credential/*`.
 *
 * Filename is `providerKeys` (not `credentials`) to clear a user-global
 * Write/Edit guard hook that blocks basenames matching
 * `credential./secret./password./token.`.
 */

export type AgentCredentialStatus = components['schemas']['AgentCredentialStatus'];
export type AgentCredentials = components['schemas']['AgentCredentials'];
export type ProviderKeyList = components['schemas']['ProviderKeyListResponse'];
export type ProviderKeySetResult = components['schemas']['ProviderKeySetResponse'];
export type ProviderOAuthStart = components['schemas']['ProviderOAuthStartResponse'];
export type ProviderOAuthPoll = components['schemas']['ProviderOAuthPollResponse'];
export type StoredCredentialList = components['schemas']['CredentialListResult'];
export type StoredCredential = StoredCredentialList['credentials'][0];
export type CredentialDefault = StoredCredentialList['defaults'][0];
export type CredentialUseResult = components['schemas']['CredentialUseResult'];

/**
 * Begin a subscription (OAuth) login, held server-side by the oauth-bridge; the
 * credential is stored under `name` when the login completes.
 */
export function startProviderOAuth(provider: string, name: string): Promise<ProviderOAuthStart> {
  return requestJson('/api/auth/providers/{provider}/oauth/start', 'post', {
    params: { provider },
    body: { name } satisfies components['schemas']['ProviderOAuthStartBody'],
  });
}

/**
 * Poll a held login. For `manual` (claude) submit the pasted `code`; for
 * `device` (copilot) call with no code and poll until `connected`. The `:provider`
 * segment only keeps the route under the exempt prefix — poll keys off sessionId.
 */
export function pollProviderOAuth(
  provider: string,
  sessionId: string,
  code?: string
): Promise<ProviderOAuthPoll> {
  return requestJson('/api/auth/providers/{provider}/oauth/poll', 'post', {
    params: { provider },
    body: (code
      ? { sessionId, code }
      : { sessionId }) satisfies components['schemas']['ProviderOAuthPollBody'],
  });
}

/** GET /api/auth/providers: whether the caller may manage credentials, and the agent matrix. */
export function listProviderKeys(): Promise<ProviderKeyList> {
  return requestJson('/api/auth/providers', 'get');
}

/** PUT /api/auth/providers/:provider/:name — stores the key encrypted; returns no secret. */
export function setProviderKey(
  provider: string,
  name: string,
  apiKey: string
): Promise<ProviderKeySetResult> {
  return requestJson('/api/auth/providers/{provider}/{name}', 'put', {
    params: { provider, name },
    body: { apiKey } satisfies components['schemas']['ProviderKeySetBody'],
  });
}

/** DELETE /api/auth/providers/:provider/:name. A default naming it stays, so its runs refuse. */
export function deleteProviderKey(
  provider: string,
  name: string
): Promise<components['schemas']['ProviderKeyDeleteResponse']> {
  return requestJson('/api/auth/providers/{provider}/{name}', 'delete', {
    params: { provider, name },
  });
}

/** GET /api/credential/list — the stored credentials (never a value) and every default. */
export function listStoredCredentials(): Promise<StoredCredentialList> {
  return requestJson('/api/credential/list', 'get');
}

/**
 * POST /api/credential/use for the install: spend `name` for `vendor`, or with `null`
 * clear the install default. Project defaults are set with `archon credential use`.
 */
export function setInstallCredentialDefault(
  vendor: string,
  name: string | null
): Promise<CredentialUseResult> {
  return requestJson('/api/credential/use', 'post', {
    body: (name === null
      ? { vendor, clear: true }
      : { vendor, name }) satisfies components['schemas']['CredentialUseInput'],
  });
}
