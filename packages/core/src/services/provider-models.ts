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
  providerModelCatalogSchema,
  withUserCredentials,
  type IAgentProvider,
  type ProviderModelCatalog,
} from '@archon/provider-contract';
import { getRegistration } from '@archon/providers';
import { loadConfig } from '../config/config-loader';
import { storedCredentialReader } from '../db/user-provider-key-store';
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
  const redact = (text: string): string =>
    redactCredentialValues(text, [
      ...(delivery?.protectedValues ?? []),
      ...collectCredentialValues(env),
    ]);
  try {
    const catalog = await listFor(request, env, delivered => {
      delivery = delivered;
    });
    // An in-process provider's answer is checked here, as the plugin wire checks a plugin's.
    const parsed = providerModelCatalogSchema.safeParse(catalog);
    if (!parsed.success)
      throw new Error(`the provider answered an invalid model list: ${parsed.error.message}`);
    if (parsed.data.state !== 'failed') return parsed.data;
    // A plugin's reason is its own text: it is masked here before it is logged or answered.
    const reason = redact(parsed.data.reason);
    getLog().warn({ provider: providerId, scope, reason }, 'providers.model_list_failed');
    return { state: 'failed', reason };
  } catch (error) {
    const aborted = signal.aborted;
    getLog().warn(
      {
        provider: providerId,
        scope,
        aborted,
        message: redact(error instanceof Error ? error.message : String(error)),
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

/** The provider's answer for the request's scope; `onDelivery` sees the user's delivery. */
async function listFor(
  request: ProviderModelsRequest,
  env: Record<string, string>,
  onDelivery: (delivery: CredentialDelivery) => void
): Promise<ProviderModelCatalog> {
  const { providerId, scope, signal } = request;
  const assistantConfig = (await loadConfig(undefined, { readOnly: true })).assistants[providerId];
  const provider = getAgentProvider(providerId);
  const listing: Parameters<IAgentProvider['listModels']>[0] = {
    scope,
    assistantConfig,
    env,
    signal,
  };
  if (request.scope === 'install') return provider.listModels(listing);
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
  if (usable.length === 0) return { state: 'not_connected' };
  // The stored rows own these credentials: a provider that needs a grant refreshed reads it
  // again from them, as a turn does.
  const delivery = deliverUserCredentials(
    usable,
    [providerId],
    storedCredentialReader(request.userId, usable)
  );
  onDelivery(delivery);
  return provider.listModels(withUserCredentials(listing, delivery.providers[providerId]));
}
