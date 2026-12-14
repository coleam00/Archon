/**
 * Pi model listing over one request runtime: what Pi resolves as available for the
 * listing's scope. Type-only Pi imports, so loading this module loads no Pi runtime.
 */
import type { ProviderModelCatalog } from '@archon/provider-contract';
import type { getSupportedThinkingLevels } from '@earendil-works/pi-ai';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { applyPiEnvOverride, type PiAuthEnv } from './auth';
import { PI_PROVIDER_ENV_VARS } from './pi-vendor-map.generated';

type ListingRuntime = Pick<
  ModelRuntime,
  'refresh' | 'getAvailable' | 'getError' | 'getModels' | 'setRuntimeApiKey'
>;

/**
 * The catalog `runtime` offers. The install listing (no delivered credentials) lists every
 * model Pi has auth for, env keys included, as a turn would. A personal listing lists only
 * the delivered backends, and fails when Pi does not accept one of them. A catalog Pi could
 * not load fails the listing rather than shortening it.
 */
export async function listPiRuntimeModels(
  runtime: ListingRuntime,
  authEnv: PiAuthEnv,
  thinkingLevels: typeof getSupportedThinkingLevels,
  signal: AbortSignal
): Promise<ProviderModelCatalog> {
  const { delivered } = authEnv;
  // Offline: listing restores the saved catalog and fetches nothing. A saved catalog Pi
  // cannot read is reported here and nowhere else.
  const { errors } = await runtime.refresh({ allowNetwork: false, signal });
  if (errors.size > 0) throw savedCatalogError(errors);
  // A turn's env key overrides Pi's stored login; the install listing sees the same keys.
  // A delivered credential is authoritative, so no env key overrides it.
  if (!delivered)
    for (const backend of Object.keys(PI_PROVIDER_ENV_VARS))
      await applyPiEnvOverride(runtime, backend, authEnv, false);
  const available = await runtime.getAvailable(undefined, { signal });
  // Pi records a catalog it could not load (models.json, provider composition, an
  // availability check) here rather than throwing, and leaves the list short or empty.
  const catalogError = runtime.getError();
  if (catalogError) throw new Error(catalogError);
  const models = delivered
    ? available.filter(model => delivered.entries[model.provider])
    : available;
  if (delivered) rejectUnaccepted(runtime, Object.keys(delivered.entries), models);
  else if (models.length === 0) return { state: 'not_connected' };
  return {
    state: 'models',
    models: models.map(model => ({
      id: `${model.provider}/${model.id}`,
      label: model.name,
      ...(model.reasoning ? { reasoningLevels: thinkingLevels(model) } : {}),
    })),
  };
}

/** One error for Pi's saved-catalog load errors, grouping backends that failed alike. */
function savedCatalogError(errors: ReadonlyMap<string, Error>): Error {
  // An unreadable models-store.json fails every backend with the same message.
  const backendsByMessage = new Map<string, string[]>();
  for (const [backend, error] of errors)
    backendsByMessage.set(error.message, [
      ...(backendsByMessage.get(error.message) ?? []),
      backend,
    ]);
  const reasons = [...backendsByMessage].map(([message, backends]) =>
    backends.length === 1
      ? `${backends[0]}: ${message}`
      : `${message} (${backends.length} providers)`
  );
  return new Error(`Pi could not load its saved model catalog: ${reasons.join('; ')}`);
}

/** Throws when a delivered backend Pi catalogs has no available model: Pi rejected it. */
function rejectUnaccepted(
  runtime: ListingRuntime,
  backends: readonly string[],
  available: readonly { provider: string }[]
): void {
  const rejected = backends.filter(
    backend =>
      runtime.getModels(backend).length > 0 && !available.some(model => model.provider === backend)
  );
  if (rejected.length > 0)
    throw new Error(`Pi does not accept the connected credential for ${rejected.join(', ')}.`);
}
