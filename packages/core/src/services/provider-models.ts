/**
 * The models a provider's connection for one Settings scope offers. The install scope is
 * the provider's own login and this server's env. The user scope is the user's own
 * connected credentials, resolved and delivered exactly as a turn for that user would
 * receive them, so a listing authenticates as that turn would.
 */
import { createLogger } from '@archon/paths';
import {
  collectCredentialValues,
  redactCredentialValues,
} from '@archon/paths/credential-redaction';
import {
  consumesStoredCredential,
  withUserCredentials,
  type IAgentProvider,
  type ProviderModelCatalog,
} from '@archon/provider-contract';
import { getRegistration } from '@archon/providers';
import { loadConfig } from '../config/config-loader';
import { deliverUserCredentials, type CredentialDelivery } from '../credentials/delivery';
import { resolveUserProviderCredentials } from '../credentials/user-provider-resolution';
import { getAgentProvider } from './provider-admission';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('providers.models');
  return cachedLog;
}

/** The install scope's env: this server process's own environment. */
export function installEnv(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)
  );
}

export type ProviderModelsRequest = { providerId: string; signal: AbortSignal } & (
  | { scope: 'install' }
  | { scope: 'user'; userId: string }
);

/**
 * List `providerId`'s models for `scope`. A user with no credential the provider consumes
 * is `not_connected`; a stored credential that cannot be used (revoked, expired,
 * unreadable, failed refresh) is `failed` with its evidence, never `not_connected`. Every
 * error becomes `failed`, never an empty list, and is logged without secrets.
 */
export async function listProviderModels(
  request: ProviderModelsRequest
): Promise<ProviderModelCatalog> {
  const { providerId, scope, signal } = request;
  const env = installEnv();
  let delivery: CredentialDelivery | undefined;
  try {
    const assistantConfig = (await loadConfig(undefined, { readOnly: true })).assistants[
      providerId
    ];
    const provider = getAgentProvider(providerId);
    const listing: Parameters<IAgentProvider['listModels']>[0] = {
      scope,
      assistantConfig,
      env,
      signal,
    };
    let catalog: ProviderModelCatalog;
    if (request.scope === 'install') {
      catalog = await provider.listModels(listing);
    } else {
      const spec = getRegistration(providerId).credentials;
      const records = await resolveUserProviderCredentials(request.userId, (vendor, kind) =>
        consumesStoredCredential(spec, vendor, kind)
      );
      const usable = [];
      for (const { provider: vendorId, stored } of records) {
        // `not_connected` here means the row was deleted after the listing.
        if (stored.state === 'not_connected') continue;
        if (stored.state !== 'usable') return { state: 'failed', reason: stored.evidence };
        usable.push({ provider: vendorId, cred: stored.credential });
      }
      // Listing never refreshes a grant, so it takes no rotation callback.
      if (usable.length === 0) return { state: 'not_connected' };
      delivery = deliverUserCredentials(usable, [providerId]);
      catalog = await provider.listModels(
        withUserCredentials(listing, delivery.providers[providerId])
      );
    }
    // The provider's reason is already redacted; it is the response, not the log.
    if (catalog.state === 'failed')
      getLog().warn({ provider: providerId, scope }, 'providers.model_list_failed');
    return catalog;
  } catch (error) {
    const aborted = signal.aborted;
    getLog().warn(
      {
        provider: providerId,
        scope,
        aborted,
        message: redactCredentialValues(error instanceof Error ? error.message : String(error), [
          ...(delivery?.protectedValues ?? []),
          ...collectCredentialValues(env),
        ]),
      },
      'providers.model_list_failed'
    );
    return {
      state: 'failed',
      reason: aborted
        ? 'the model lookup did not answer in time'
        : 'the model lookup failed unexpectedly',
    };
  }
}
