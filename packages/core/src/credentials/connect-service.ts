/**
 * Connect surface for the install's named AI-provider credentials (#6520).
 *
 * Stores the `api_key` kind and the subscription (OAuth) blob the oauth-bridge mints, each
 * under a vendor and a name: validate the vendor is one the delivery map understands (fail
 * fast on a typo before encrypting a key that could never be delivered) and the name, then
 * upsert it encrypted through the store. Storing under an existing name replaces it.
 */
import { createLogger } from '@archon/paths';
import type { StoredCredentialKind } from '@archon/provider-contract';
import { normalizeCredentialVendor, type OAuthCredentials } from './delivery';
import { isConnectableVendor, listConnectableVendors } from './catalog';
import { SUBSCRIPTION_PROVIDERS } from './oauth-providers';
import { saveCredential } from '../db/named-credentials';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('credentials.connect');
  return cachedLog;
}

/**
 * A caller-supplied input was invalid (blank key, unknown vendor, bad name). Distinct from a
 * storage failure so the API layer can map it to a 400 with a safe, caller-facing message,
 * while encryption/DB errors stay opaque 500s and never echo their internal message.
 */
export class InvalidProviderKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidProviderKeyError';
  }
}

/** A credential name: what `credential use` and every refusal quote, so it stays plain. */
const CREDENTIAL_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** Why `name` cannot name a new credential, or undefined when it can. */
export function credentialNameError(name: string): string | undefined {
  return CREDENTIAL_NAME.test(name)
    ? undefined
    : `Credential name '${name}' is not valid: use 1-64 lowercase letters, digits, '-' or '_', starting with a letter or digit.`;
}

/** Throws {@link InvalidProviderKeyError} when `name` cannot name a new credential. */
export function assertCredentialName(name: string): void {
  const error = credentialNameError(name);
  if (error) throw new InvalidProviderKeyError(error);
}

/** Secret-free result of a stored credential: safe to return from an API. */
export interface PersistedCredential {
  vendor: string;
  name: string;
  kind: StoredCredentialKind;
}

/**
 * Validate and store an API key as the credential `name` of a vendor. Accepts legacy
 * agent-keyed ids (`claude`/`codex`/`copilot`) and stores under the vendor-canonical id.
 * Throws {@link InvalidProviderKeyError} (before any DB write) when the key is blank, the
 * name is not valid or the vendor is not in the registry-derived connectable catalog; any
 * other throw is a storage failure. The plaintext key is encrypted inside the store and is
 * never logged.
 */
export async function persistProviderApiKey(
  provider: string,
  name: string,
  apiKey: string
): Promise<PersistedCredential> {
  const trimmedKey = apiKey.trim();
  if (!trimmedKey) {
    throw new InvalidProviderKeyError('API key must not be empty.');
  }
  const vendor = normalizeCredentialVendor(provider);
  if (!isConnectableVendor(vendor)) {
    throw new InvalidProviderKeyError(
      `Unknown provider '${provider}'. Known: ${listConnectableVendors().join(', ')}.`
    );
  }
  assertCredentialName(name);
  await saveCredential({ vendor, name, kind: 'api_key', apiKey: trimmedKey });
  // Never log the key value: vendor and name only.
  getLog().info({ vendor, name }, 'provider_api_key.persisted');
  return { vendor, name, kind: 'api_key' };
}

/**
 * Store a subscription credential blob as the credential `name` of a vendor. Accepts legacy
 * agent-keyed ids and stores under the vendor-canonical id. Throws
 * {@link InvalidProviderKeyError} when the vendor has no subscription flow or the name is
 * not valid. The blob is encrypted inside the store and never logged; it is refreshed on
 * read by `readCredential`.
 */
export async function persistProviderOAuth(
  provider: string,
  name: string,
  oauthCreds: OAuthCredentials
): Promise<PersistedCredential> {
  const vendor = normalizeCredentialVendor(provider);
  if (!SUBSCRIPTION_PROVIDERS.has(vendor)) {
    throw new InvalidProviderKeyError(
      `Provider '${provider}' does not support subscription login. ` +
        `Subscription providers: ${[...SUBSCRIPTION_PROVIDERS].sort().join(', ')}.`
    );
  }
  assertCredentialName(name);
  await saveCredential({ vendor, name, kind: 'oauth', oauthCreds });
  getLog().info({ vendor, name }, 'provider_oauth.persisted');
  return { vendor, name, kind: 'oauth' };
}
