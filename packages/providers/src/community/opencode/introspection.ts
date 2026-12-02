/**
 * OpenCode credential-surface introspection (#1955).
 *
 * OpenCode's backend universe is the models.dev catalog, resolved by the
 * embedded server at runtime — there is no static list Archon could declare
 * (the registration carries `credentials: { kind: 'dynamic' }`). This module
 * proxies the embedded server's own introspection endpoints:
 *
 *   GET /provider       → full catalog (id, name, env var names, models) +
 *                         which providers are currently `connected`
 *   GET /provider/auth  → per-provider auth methods (oauth | api, labeled)
 *
 * Heavyweight by design: acquiring the embedded runtime starts the OpenCode
 * server if it isn't already running. Callers (the console settings card)
 * must hit this on demand — never from a passive settings-page load.
 *
 * Per-user limitation: OpenCode's auth store is server-global (`PUT
 * /auth/{id}` writes the shared auth.json), so `connected` reflects the
 * install, not the calling user.
 */
import { createLogger } from '@archon/paths';
import type { ProviderModelList } from '@archon/provider-contract';
import type { OpencodeClient, ProviderListResponse } from '@opencode-ai/sdk';
import { acquireEmbeddedRuntime, releaseEmbeddedRuntime, type EmbeddedRuntime } from './runtime';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('provider.opencode');
  return cachedLog;
}

/** One auth method an OpenCode provider supports. */
export interface OpencodeAuthMethod {
  type: 'oauth' | 'api';
  label: string;
}

/** One OpenCode backend provider, introspected from the embedded server. */
export interface OpencodeCredentialProvider {
  id: string;
  name: string;
  /** Env var names the provider reads its API key from. */
  env: string[];
  /** Whether the embedded server reports the provider as authenticated (install-wide). */
  connected: boolean;
  /** Number of models the catalog lists for this provider. */
  modelCount: number;
  authMethods: OpencodeAuthMethod[];
}

export interface OpencodeCredentialIntrospection {
  providers: OpencodeCredentialProvider[];
}

function getProviderClient(runtime: EmbeddedRuntime): OpencodeClient['provider'] {
  const client = runtime.client as EmbeddedRuntime['client'] &
    Partial<Pick<OpencodeClient, 'provider'>>;
  if (!client.provider?.list) {
    throw new Error('Embedded OpenCode server does not expose provider introspection');
  }
  return client.provider;
}

async function fetchProviderCatalog(
  provider: OpencodeClient['provider'],
  signal?: AbortSignal
): Promise<ProviderListResponse> {
  const { data, response } = await provider.list({ signal });
  signal?.throwIfAborted();
  if (response?.ok === false) {
    throw new Error(`OpenCode provider list returned HTTP ${response.status}`);
  }
  if (!Array.isArray(data?.all)) {
    throw new Error(
      'Embedded OpenCode server returned a malformed provider list (missing data.all)'
    );
  }
  return data;
}

export async function listOpencodeModels(signal: AbortSignal): Promise<ProviderModelList> {
  signal.throwIfAborted();
  const runtime = await acquireEmbeddedRuntime(signal);
  try {
    const catalog = await fetchProviderCatalog(getProviderClient(runtime), signal);
    if (!Array.isArray(catalog.connected)) {
      throw new Error(
        'Embedded OpenCode server returned a malformed provider list (missing data.connected)'
      );
    }
    if (catalog.connected.length === 0) {
      return { source: 'catalog', status: 'not_connected', models: [] };
    }
    const connected = new Set(catalog.connected);
    return {
      source: 'catalog',
      models: catalog.all
        .filter(backend => connected.has(backend.id))
        .flatMap(backend =>
          Object.entries(backend.models).map(([id, model]) => ({
            id: `${backend.id}/${id}`,
            label: model.name,
          }))
        ),
    };
  } finally {
    releaseEmbeddedRuntime(runtime);
  }
}

/**
 * Introspect OpenCode's provider catalog + auth state via the embedded server.
 * Starts the runtime if needed and releases the reference when done. Throws on
 * runtime/introspection failure — callers map it to a 503, never a silent [].
 */
export async function introspectOpencodeCredentials(
  signal?: AbortSignal
): Promise<OpencodeCredentialIntrospection> {
  const runtime: EmbeddedRuntime = await acquireEmbeddedRuntime(signal);
  try {
    const provider = getProviderClient(runtime);
    if (!provider.auth) {
      throw new Error('Embedded OpenCode server does not expose provider authentication methods');
    }
    const [catalog, authResult] = await Promise.all([
      fetchProviderCatalog(provider, signal),
      provider.auth({ signal }),
    ]);
    const connected = new Set(catalog.connected);
    const authMethods = authResult.data ?? {};
    const providers = catalog.all
      .map(p => ({
        id: p.id,
        name: p.name,
        env: p.env ?? [],
        connected: connected.has(p.id),
        modelCount: Object.keys(p.models ?? {}).length,
        authMethods: authMethods[p.id] ?? [],
      }))
      .sort((a, b) => a.id.localeCompare(b.id));
    getLog().debug(
      { providerCount: providers.length, connectedCount: connected.size },
      'opencode.credential_introspection_completed'
    );
    return { providers };
  } finally {
    releaseEmbeddedRuntime(runtime);
  }
}
