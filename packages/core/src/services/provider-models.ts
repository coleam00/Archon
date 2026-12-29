/**
 * The models a provider's connection offers, for Settings and for run preflight. A
 * connection is either the install's (the provider's native login and this server's env) or
 * a set of stored credentials by name, delivered exactly as a turn receives them, so a
 * listing authenticates as the turn it judges would. The Settings `user` scope (the provider
 * contract's name for it) is the stored credentials a turn outside any project spends.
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
import { StoredCredentialDeliveryError } from '@archon/workflows/run-preflight';
import { loadConfig } from '../config/config-loader';
import { deliverRunCredentials } from '../credentials/run-credentials';
import { selectCredential } from '../credentials/selection';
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

/** Stored credentials by name, as run preflight records what a run spends. */
type StoredCredentialRef = { vendor: string; name: string };

/** Whose login a listing authenticates with. */
export type ModelListingConnection =
  | { kind: 'install' }
  | { kind: 'stored'; credentials: readonly StoredCredentialRef[] };

/** How long a listing answers for its connection before the provider is asked again. */
export const MODEL_LISTING_TTL_MS = 5 * 60_000;
const MODEL_LISTING_TIMEOUT_MS = 20_000;

// One listing per provider and connection, shared by Settings and run preflight. The key
// carries the credential selection, so a changed default or a project's own credential
// reads its own entry; the provider set is fixed per process (`registerProvider` refuses a
// duplicate id). Every answer is kept, `failed` included, so an outage costs one lookup per
// TTL rather than one per run start. Concurrent callers share the lookup in flight.
const listings = new Map<string, { expiresAt: number; answer: Promise<ProviderModelCatalog> }>();

/**
 * `providerId`'s models for `connection`, from the cache unless `fresh` or expired. Never
 * rejects: every error becomes `failed` with a reason that carries no secret, never an
 * empty list, and is logged without secrets.
 */
export function listModelsForConnection(
  providerId: string,
  connection: ModelListingConnection,
  options: { fresh?: boolean } = {}
): Promise<ProviderModelCatalog> {
  const key = JSON.stringify([
    providerId,
    connection.kind === 'install'
      ? connection
      : {
          ...connection,
          credentials: [...connection.credentials].sort((a, b) => a.vendor.localeCompare(b.vendor)),
        },
  ]);
  const now = Date.now();
  const cached = listings.get(key);
  if (!options.fresh && cached && cached.expiresAt > now) return cached.answer;
  const answer = lookUp(providerId, connection);
  listings.set(key, { expiresAt: now + MODEL_LISTING_TTL_MS, answer });
  return answer;
}

async function lookUp(
  providerId: string,
  connection: ModelListingConnection
): Promise<ProviderModelCatalog> {
  const env = installEnv();
  const signal = AbortSignal.timeout(MODEL_LISTING_TIMEOUT_MS);
  let protectedValues: readonly string[] = [];
  const redact = (text: string): string =>
    redactCredentialValues(text, [...protectedValues, ...collectCredentialValues(env)]);
  const failed = (reason: string, fields: Record<string, unknown> = { reason }) => {
    getLog().warn(
      { provider: providerId, connection: connection.kind, ...fields },
      'providers.model_list_failed'
    );
    return { state: 'failed', reason } as const;
  };
  try {
    const catalog = await askProvider(providerId, connection, { env, signal }, values => {
      protectedValues = values;
    });
    // An in-process provider's answer is checked here, as the plugin wire checks a plugin's.
    const parsed = providerModelCatalogSchema.safeParse(catalog);
    if (!parsed.success)
      throw new Error(`the provider answered an invalid model list: ${parsed.error.message}`);
    // A plugin's reason is its own text: it is masked here before it is logged or answered.
    return parsed.data.state === 'failed' ? failed(redact(parsed.data.reason)) : parsed.data;
  } catch (error) {
    if (error instanceof StoredCredentialDeliveryError) return failed(deliveryFailure(error));
    const message = redact(error instanceof Error ? error.message : String(error));
    return failed(
      signal.aborted
        ? 'the model lookup did not answer in time'
        : 'the model lookup failed unexpectedly',
      { aborted: signal.aborted, message }
    );
  }
}

/** The provider's own answer; `onDelivery` sees the delivered values to redact. */
async function askProvider(
  providerId: string,
  connection: ModelListingConnection,
  request: { env: Record<string, string>; signal: AbortSignal },
  onDelivery: (protectedValues: readonly string[]) => void
): Promise<ProviderModelCatalog> {
  const { assistants } = await loadConfig();
  const provider = getAgentProvider(providerId);
  const listing: Parameters<IAgentProvider['listModels']>[0] = {
    ...request,
    scope: connection.kind === 'install' ? 'install' : 'user',
    assistantConfig: assistants[providerId],
  };
  if (connection.kind === 'install') return provider.listModels(listing);
  // The stored credentials own these: a provider that needs a grant refreshed reads it
  // again from them, as a turn does.
  const delivery = await deliverRunCredentials(connection.credentials, [providerId]);
  onDelivery(delivery.protectedValues);
  return provider.listModels(withUserCredentials(listing, delivery.providers[providerId]));
}

/** Why a named stored credential could not be delivered; never its value. */
function deliveryFailure({ vendor, status }: StoredCredentialDeliveryError): string {
  return status.state === 'unusable' || status.state === 'check_failed'
    ? status.evidence
    : `the stored ${vendor} credential is no longer stored`;
}

/**
 * The stored credentials a turn outside any project spends for `providerId`: for each
 * vendor the provider consumes, the one the install chose (`selectCredential`). A
 * selection that refuses answers its message and fixes.
 */
export async function installStoredCredentials(
  providerId: string
): Promise<{ credentials: StoredCredentialRef[] } | { failed: string; fixes: readonly string[] }> {
  const spec = getRegistration(providerId).credentials;
  const vendors = spec.kind === 'static' ? spec.specs.map(entry => entry.vendor) : [];
  const credentials: StoredCredentialRef[] = [];
  for (const vendor of new Set(vendors)) {
    const selection = await selectCredential(vendor, null);
    if (selection.state === 'refused') return { failed: selection.message, fixes: selection.fixes };
    if (selection.state === 'native') continue;
    if (!consumesStoredCredential(spec, vendor, selection.kind)) continue;
    credentials.push({ vendor, name: selection.name });
  }
  return { credentials };
}

export interface ProviderModelsRequest {
  providerId: string;
  scope: 'install' | 'user';
  /** Ask the provider again rather than answer from the cache. */
  fresh?: boolean;
}

/**
 * List `providerId`'s models for a Settings scope. With no chosen stored credential the
 * provider consumes, the `user` scope is `not_connected`; a selection that refuses, or a
 * chosen credential that cannot be used, is `failed` with its reason.
 */
export async function listProviderModels(
  request: ProviderModelsRequest
): Promise<ProviderModelCatalog> {
  const { providerId, scope, fresh } = request;
  if (scope === 'install')
    return listModelsForConnection(providerId, { kind: 'install' }, { fresh });
  const stored = await installStoredCredentials(providerId);
  if ('failed' in stored) return { state: 'failed', reason: stored.failed };
  if (stored.credentials.length === 0) return { state: 'not_connected' };
  return listModelsForConnection(
    providerId,
    { kind: 'stored', credentials: stored.credentials },
    { fresh }
  );
}

/** The connection a run spends: its chosen stored credentials, or none for the install's. */
export function runConnection(credentials: readonly StoredCredentialRef[]): ModelListingConnection {
  return credentials.length === 0 ? { kind: 'install' } : { kind: 'stored', credentials };
}

/**
 * How long a run start waits for a listing. Most runs start in a fresh process (CLI, trigger,
 * wake), whose cache is cold, so the full lookup bound would be paid on nearly every start.
 */
export const RUN_LISTING_WAIT_MS = 3_000;

/**
 * `WorkflowDeps.listRunModels`: the listing for exactly the stored credentials preflight
 * chose for a run; none means the provider's native login and the server env. A listing
 * that does not answer within `waitMs` is `failed`, so the run starts unchecked and records
 * the miss. The lookup itself keeps going within its own bound and fills the cache for the
 * next start in this process. Doctor waits for the whole lookup instead
 * (`listModelsForConnection`).
 */
export async function listRunModels(
  providerId: string,
  credentials: readonly StoredCredentialRef[],
  waitMs = RUN_LISTING_WAIT_MS
): Promise<ProviderModelCatalog> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<ProviderModelCatalog>(resolve => {
    timer = setTimeout(
      () =>
        resolve({
          state: 'failed',
          reason: `the model listing did not answer within ${waitMs / 1000}s of run start`,
        }),
      waitMs
    );
    // A run start that ends sooner must not be held open by this timer.
    timer.unref();
  });
  try {
    return await Promise.race([
      listModelsForConnection(providerId, runConnection(credentials)),
      late,
    ]);
  } finally {
    clearTimeout(timer);
  }
}
