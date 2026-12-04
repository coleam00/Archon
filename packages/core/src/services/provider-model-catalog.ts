import { homedir } from 'node:os';
import {
  consumesStoredCredential,
  providerModelListSchema,
  providerModelSchema,
  providerModelSourceSchema,
  type ProviderModelListRequest,
} from '@archon/provider-contract';
import { PluginRemoteError } from '@archon/provider-contract/plugin';
import { getRegistration } from '@archon/providers';
import { z } from 'zod';
import { loadConfig } from '../config/config-loader';
import { isPerUserProviderKeysEnabled } from '../credentials/config';
import { deliverCredential } from '../credentials/delivery';
import { resolveUserProviderCredentials } from '../credentials/user-provider-resolution';
import { getAgentProvider } from './provider-admission';

type CatalogScope = { scope: 'install' } | { scope: 'user'; userId: string };

export const providerCatalogScopeSchema = z.enum(['install', 'user']);

export const providerModelCatalogResultSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ready'),
    source: providerModelSourceSchema,
    credentialScope: providerCatalogScopeSchema,
    models: z.array(providerModelSchema),
  }),
  z.object({ status: z.literal('not_connected') }),
  z.object({ status: z.literal('unsupported') }),
  z.object({
    status: z.literal('unavailable'),
    reason: z.enum(['timeout', 'query_failed']),
  }),
]);

type CatalogResult = z.infer<typeof providerModelCatalogResultSchema>;

async function prepareCatalogRequest(
  registration: ReturnType<typeof getRegistration>,
  scope: CatalogScope,
  signal: AbortSignal
): Promise<
  | { request: ProviderModelListRequest; credentialScope: CatalogScope['scope'] }
  | Extract<CatalogResult, { status: 'unavailable' }>
> {
  const request: ProviderModelListRequest = { signal };
  const install = { request, credentialScope: 'install' } as const;
  if (!registration.capabilities.modelCatalogContext) return install;

  const config = await loadConfig(undefined, { readOnly: true });
  signal.throwIfAborted();
  request.cwd = homedir();
  request.assistantConfig = config.assistants[registration.id];

  const vendor = registration.credentials.vendorFor(undefined);
  if (scope.scope === 'install' || vendor === undefined || !isPerUserProviderKeysEnabled())
    return install;
  const [record] = await resolveUserProviderCredentials(scope.userId, vendor);
  signal.throwIfAborted();
  // A missing connection inherits the install login. A failed connection must surface
  // before it can accidentally list models for a different account.
  if (!record || record.stored.state === 'not_connected') return install;
  if (
    record.stored.state !== 'usable' ||
    // A refresh can return a live token even after another grant replaced the stored one.
    record.stored.storedStatus !== undefined ||
    !consumesStoredCredential(registration.credentials, vendor, record.stored.credential.kind)
  ) {
    return { status: 'unavailable', reason: 'query_failed' };
  }

  const { env } = deliverCredential(record.provider, record.stored.credential);
  const credentialKeys = Object.keys(env);
  return {
    request: {
      ...request,
      env,
      userCredentialEnvKeys: credentialKeys,
      protectedEnvKeys: credentialKeys,
    },
    credentialScope: 'user',
  };
}

/** Catalog context belongs to the Settings scope. A future run resolves its own project and environment. */
export async function discoverProviderModelCatalog(
  providerId: string,
  scope: CatalogScope,
  signal: AbortSignal
): Promise<CatalogResult> {
  signal.throwIfAborted();
  const registration = getRegistration(providerId);
  const provider = getAgentProvider(providerId);
  if (!provider.listModels) return { status: 'unsupported' };

  const prepared = await prepareCatalogRequest(registration, scope, signal);
  signal.throwIfAborted();
  if ('status' in prepared) return prepared;

  try {
    const catalog = providerModelListSchema.parse(await provider.listModels(prepared.request));
    signal.throwIfAborted();
    if (catalog.status === 'not_connected') {
      return prepared.credentialScope === 'user'
        ? { status: 'unavailable', reason: 'query_failed' }
        : { status: 'not_connected' };
    }
    return {
      status: 'ready',
      source: registration.capabilities.modelCatalogContext
        ? (catalog.source ?? 'catalog')
        : 'catalog',
      credentialScope: prepared.credentialScope,
      models: catalog.models,
    };
  } catch (error) {
    if (error instanceof PluginRemoteError && error.code === -32601)
      return { status: 'unsupported' };
    throw error;
  }
}
